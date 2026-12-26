import { acct, posted, readBalance, type Actor, type Db, type Sql } from "@maollar/core";
import { formatAmount, parseAmount, type Amount } from "@maollar/shared";
import { DomainError, eventInput, newId, requireAdmin, type CommandOptions } from "./common.js";
import type { DomainKernel } from "./kernel.js";
import { AFTER_SALE_DAYS } from "./orders.js";

/**
 * 给商家、物流商的结算付款（docs/07 B49）。
 *
 * 钱由负责人在银行或 Airwallex 线下转出，后台登记一笔 SettlementPaid（核心记账规则，只追加）。
 * 只能付"已确认收货且过了售后期、没有未结束售后申请"的订单那部分（docs/03），其余应付先压着，
 * 以免货没到或还在售后期内钱先付出去、之后退款追不回来。银行流水号、备注只进私密部分。
 */

export type SettlementParty = { supplierId: string } | { carrier: string };
export const SETTLEMENT_STREAM = "settlement";

function accountOf(party: SettlementParty, currency: "USD" | "CNY") {
  return "supplierId" in party ? acct.payable(party.supplierId, currency) : acct.carrierPayable(party.carrier, currency);
}

/**
 * 某个应付账户：总额、压着的（还没确认收货的订单）、现在可付的。
 * 压着的 = 状态为已付款、已发货的订单在这个账户上的净入账（只算正数）。
 */
export async function settleable(db: Sql, account: string, now: Date = new Date()): Promise<{ owed: Amount; held: Amount; payable: Amount }> {
  const owed = posted(await readBalance(db, account));
  // 压着的：还没确认收货、确认收货后还在售后期内（docs/03），或有未结束售后申请的订单
  const { rows } = await db.query<{ ref: string; net: string }>(
    `SELECT t.ref, sum(CASE WHEN t.credit = $1 THEN t.amount ELSE -t.amount END)::text AS net
       FROM ledger_transfers t JOIN orders_view o ON o.id = t.ref
      WHERE t.kind = 'single' AND (t.credit = $1 OR t.debit = $1)
        AND (o.status IN ('paid', 'shipped')
             OR (o.status = 'delivered' AND (o.delivered_at IS NULL OR o.delivered_at > $2::timestamptz - make_interval(days => $3)))
             OR coalesce(o.after_sale->>'status', '') = 'open')
      GROUP BY t.ref`,
    [account, now.toISOString(), AFTER_SALE_DAYS],
  );
  let held = rows.reduce((h, r) => {
    const n = parseAmount(r.net);
    return n > 0n ? h + n : h;
  }, 0n);
  // 已付过的款不按订单记，压着的部分最多等于应付总额
  if (held > owed) held = owed > 0n ? owed : 0n;
  const payable = owed - held;
  return { owed, held, payable: payable > 0n ? payable : 0n };
}

export function settlementCommands(kernel: DomainKernel) {
  return {
    async record(
      db: Db,
      actor: Actor,
      input: SettlementParty & {
        currency: "USD" | "CNY";
        amount: string;
        /** 人民币付款时：实际花掉的美元 */
        usdSpent?: string | undefined;
        provider?: string | undefined;
        /** 银行或 Airwallex 的流水号（私密） */
        reference?: string | undefined;
        note?: string | undefined;
      },
      opts: CommandOptions & { now?: Date } = {},
    ) {
      requireAdmin(actor);
      const amount = parseAmount(input.amount);
      if (amount <= 0n) throw new DomainError("INCOMPLETE", "amount must be positive");
      if (input.currency === "CNY" && !(input.usdSpent && parseAmount(input.usdSpent) > 0n)) {
        throw new DomainError("INCOMPLETE", "usdSpent is required when paying in CNY");
      }
      const account = accountOf(input, input.currency);
      // 可付金额必须在写入的同一事务里、拿到全局锁之后再查：事务外的读可能是缓存的旧值（Hyperdrive 默认缓存读查询），
      // 两笔同时登记也可能都通过，把还没确认收货的那部分付出去
      const guard = async (tx: Sql) => {
        const s = await settleable(tx, account, opts.now);
        if (amount > s.payable) {
          throw new DomainError("INVALID_STATE", `only ${formatAmount(s.payable)} ${input.currency} can be paid now (owed ${formatAmount(s.owed)}, held for undelivered orders ${formatAmount(s.held)})`, {
            owed: formatAmount(s.owed),
            held: formatAmount(s.held),
            payable: formatAmount(s.payable),
          });
        }
      };
      const batchId = newId("stl");
      const pub = {
        ...("supplierId" in input ? { supplierId: input.supplierId } : { carrier: input.carrier }),
        batchId,
        currency: input.currency,
        amount: formatAmount(amount),
        ...(input.currency === "CNY" ? { usdSpent: formatAmount(parseAmount(input.usdSpent!)) } : {}),
        ...(input.provider ? { provider: input.provider } : {}),
      };
      const priv = input.reference || input.note ? { ...(input.reference ? { reference: input.reference } : {}), ...(input.note ? { note: input.note } : {}) } : undefined;
      const { now: _now, ...commandOpts } = opts;
      const r = await kernel.commit(db, { ...eventInput(actor, SETTLEMENT_STREAM, batchId, 0, "SettlementPaid", pub, { ...commandOpts, private: priv }), guard });
      return { batchId, seq: r.event.seq };
    },
  };
}

/** 已登记的结算付款，最新的在前；流水号、备注从私密部分读（只给管理员） */
export async function listSettlements(db: Sql, limit = 200) {
  const { rows } = await db.query<{ seq: string | number; occurred_at: string; public: unknown; actor: unknown; payload: unknown }>(
    `SELECT e.seq, e.occurred_at, e.public, e.actor, p.payload
       FROM events e LEFT JOIN event_private p ON p.seq = e.seq
      WHERE e.type = 'SettlementPaid' ORDER BY e.seq DESC LIMIT $1`,
    [limit],
  );
  const parse = <T>(v: unknown) => (typeof v === "string" ? JSON.parse(v) : v) as T;
  return rows.map((r) => {
    const p = parse<Record<string, string>>(r.public);
    const priv = parse<{ reference?: string; note?: string } | null>(r.payload) ?? {};
    const actor = parse<{ kind: string; id: string }>(r.actor);
    return {
      seq: Number(r.seq),
      at: new Date(r.occurred_at).toISOString(),
      batchId: p.batchId!,
      party: p.supplierId ? `supplier:${p.supplierId}` : `carrier:${p.carrier}`,
      currency: p.currency!,
      amount: p.amount!,
      usdSpent: p.usdSpent ?? null,
      provider: p.provider ?? null,
      reference: priv.reference ?? null,
      note: priv.note ?? null,
      by: `${actor.kind}:${actor.id}`,
    };
  });
}
