import { acct, readBalance, spendable, type Actor, type Db, type Projector, type Sql } from "@maollar/core";
import { formatAmount, isSolanaAddress, parseAmount } from "@maollar/shared";
import { z } from "zod";
import { DomainError, decimal, eventInput, id, loadStream, newId } from "./common.js";
import type { DomainKernel } from "./kernel.js";

/**
 * 兑换 Maocoin → 链上 MAO（docs/06 §13）。
 * - 收币地址绑定一次后锁定；更换要等生效时间（默认 7 天），期间不能兑换。
 * - 兑换只发往申请时固定的地址；记账见核心规则 MaocoinExchangeRequested / Settled / Failed。
 * - 公开日志只有匿名的 buyerRef 和数量；收币地址在私密部分（链上交易本身是公开的）。
 */

export const PAYOUT_STREAM = "payout";
export const EXCHANGE_STREAM = "exchange";
export const CONTROL_STREAM = "exchange-control";

const wallet = z.string().min(1).max(40);
const address = z.string().refine(isSolanaAddress, "not a Solana address");

export const exchangeEvents = {
  PayoutAddressBound: z.object({ buyerRef: id, wallet }).strict(),
  PayoutAddressChangeRequested: z.object({ buyerRef: id, wallet, effectiveAt: z.string().datetime() }).strict(),
  PayoutAddressChangeCancelled: z.object({ buyerRef: id, by: z.enum(["buyer", "freeze"]) }).strict(),
  ExchangePaused: z.object({ reason: z.string().min(1).max(200) }).strict(),
  ExchangeResumed: z.object({ note: z.string().max(200).optional() }).strict(),
};

const privateAddress = z.object({ address }).strict();

export type ExchangeLimits = {
  /** 单笔最少、最多 */
  minimum: string;
  perTx: string;
  /** 每个用户 24 小时内 */
  perUserDay: string;
  /** 全平台 24 小时内 */
  platformDay: string;
};

export type PayoutState = {
  address: string;
  wallet: string;
  boundAt: string;
  pending: { address: string; wallet: string; effectiveAt: string } | null;
};

type PayoutRow = {
  address: string;
  wallet: string;
  bound_at: string;
  pending_address: string | null;
  pending_wallet: string | null;
  pending_effective_at: string | null;
};

const iso = (v: unknown) => new Date(String(v)).toISOString();

/** 当前生效的收币地址：更换到期后自动生效 */
export async function payoutState(db: Sql, buyerRef: string, now = new Date()): Promise<PayoutState | null> {
  const { rows } = await db.query<PayoutRow>("SELECT * FROM payout_addresses_view WHERE buyer_ref = $1", [buyerRef]);
  const r = rows[0];
  if (!r) return null;
  if (r.pending_address && r.pending_effective_at && new Date(r.pending_effective_at) <= now) {
    return { address: r.pending_address, wallet: r.pending_wallet ?? "", boundAt: iso(r.pending_effective_at), pending: null };
  }
  return {
    address: r.address,
    wallet: r.wallet,
    boundAt: iso(r.bound_at),
    pending: r.pending_address ? { address: r.pending_address, wallet: r.pending_wallet ?? "", effectiveAt: iso(r.pending_effective_at) } : null,
  };
}

export async function maocoinBalance(db: Sql, buyerRef: string) {
  const b = await readBalance(db, acct.available(buyerRef));
  return {
    /** 可兑换、可用 */
    available: formatAmount(spendable(b)),
    /** 等待确认收货解冻的奖励 */
    frozen: formatAmount(b.creditsPending),
    /** 兑换处理中（已预留） */
    exchanging: formatAmount(b.debitsPending),
  };
}

export async function exchangePaused(db: Sql): Promise<{ paused: boolean; reason: string | null; changedAt: string | null }> {
  const { rows } = await db.query<{ paused: boolean; reason: string | null; changed_at: string }>("SELECT * FROM exchange_control_view WHERE id = 1");
  const r = rows[0];
  return r ? { paused: r.paused, reason: r.reason, changedAt: iso(r.changed_at) } : { paused: false, reason: null, changedAt: null };
}

/** 24 小时内已申请（未失败）的数量 */
export async function exchangedSince(db: Sql, since: Date, buyerRef?: string) {
  const { rows } = await db.query<{ total: string | null }>(
    `SELECT COALESCE(SUM(amount), 0)::text AS total FROM exchanges_view
      WHERE status <> 'failed' AND requested_at > $1 ${buyerRef ? "AND buyer_ref = $2" : ""}`,
    buyerRef ? [since.toISOString(), buyerRef] : [since.toISOString()],
  );
  return parseAmount(String(rows[0]?.total ?? "0"));
}

export type ExchangeRow = {
  exchangeId: string;
  amount: string;
  address: string;
  status: "requested" | "settled" | "failed";
  requestedAt: string;
  resolvedAt: string | null;
  txSignature: string | null;
  reason: string | null;
};

function toRow(r: Record<string, unknown>): ExchangeRow {
  return {
    exchangeId: String(r.exchange_id),
    amount: formatAmount(parseAmount(String(r.amount))),
    address: String(r.address),
    status: r.status as ExchangeRow["status"],
    requestedAt: iso(r.requested_at),
    resolvedAt: r.resolved_at ? iso(r.resolved_at) : null,
    txSignature: (r.tx_signature as string | null) ?? null,
    reason: (r.reason as string | null) ?? null,
  };
}

export async function myExchanges(db: Sql, buyerRef: string, limit = 20) {
  const { rows } = await db.query<Record<string, unknown>>(
    "SELECT * FROM exchanges_view WHERE buyer_ref = $1 ORDER BY requested_at DESC LIMIT $2",
    [buyerRef, limit],
  );
  return rows.map(toRow);
}

/** 公开的兑换记录：不含买家编号，地址只显示首尾（完整地址可在链上交易里看到） */
export async function publicExchanges(db: Sql, limit = 50) {
  const { rows } = await db.query<Record<string, unknown>>("SELECT * FROM exchanges_view ORDER BY requested_at DESC LIMIT $1", [limit]);
  return rows.map(toRow).map((x) => ({ ...x, address: `${x.address.slice(0, 4)}…${x.address.slice(-4)}` }));
}

export async function pendingExchanges(db: Sql, limit = 20) {
  const { rows } = await db.query<Record<string, unknown>>(
    "SELECT * FROM exchanges_view WHERE status = 'requested' ORDER BY requested_at LIMIT $1",
    [limit],
  );
  return rows.map(toRow);
}

export async function getExchange(db: Sql, exchangeId: string) {
  const { rows } = await db.query<Record<string, unknown>>("SELECT * FROM exchanges_view WHERE exchange_id = $1", [exchangeId]);
  return rows[0] ? toRow(rows[0]) : null;
}

export function exchangeCommands(kernel: DomainKernel) {
  const system: Actor = { kind: "system", id: "exchange" };

  async function payoutVersion(db: Db, buyerRef: string) {
    return (await loadStream(db, PAYOUT_STREAM, buyerRef)).length;
  }

  return {
    /** 首次绑定收币地址（调用方已核验钱包签名和双重验证） */
    async bindAddress(db: Db, actor: Actor, buyerRef: string, input: { address: string; wallet: string }) {
      const priv = privateAddress.parse({ address: input.address });
      if (await payoutState(db, buyerRef)) throw new DomainError("ALREADY_EXISTS", "a payout address is already bound; request a change instead");
      const r = await kernel.commit(
        db,
        eventInput(actor, PAYOUT_STREAM, buyerRef, await payoutVersion(db, buyerRef), "PayoutAddressBound", { buyerRef, wallet: input.wallet }, { private: priv }),
      );
      return { seq: r.event.seq };
    },

    /** 申请更换地址：到 effectiveAt 才生效，期间不能兑换 */
    async requestAddressChange(db: Db, actor: Actor, buyerRef: string, input: { address: string; wallet: string; effectiveAt: string }) {
      const priv = privateAddress.parse({ address: input.address });
      const current = await payoutState(db, buyerRef);
      if (!current) throw new DomainError("INVALID_STATE", "no payout address bound yet");
      if (current.address === input.address) throw new DomainError("INVALID_STATE", "this address is already bound");
      const r = await kernel.commit(
        db,
        eventInput(
          actor,
          PAYOUT_STREAM,
          buyerRef,
          await payoutVersion(db, buyerRef),
          "PayoutAddressChangeRequested",
          { buyerRef, wallet: input.wallet, effectiveAt: input.effectiveAt },
          { private: priv },
        ),
      );
      return { seq: r.event.seq };
    },

    async cancelAddressChange(db: Db, actor: Actor, buyerRef: string, by: "buyer" | "freeze") {
      const current = await payoutState(db, buyerRef);
      if (!current?.pending) return { cancelled: false };
      await kernel.commit(db, eventInput(actor, PAYOUT_STREAM, buyerRef, await payoutVersion(db, buyerRef), "PayoutAddressChangeCancelled", { buyerRef, by }));
      return { cancelled: true };
    },

    /**
     * 申请兑换：检查总开关、地址、余额和上限后预留 Maocoin。
     * 调用方负责双重验证和账户冷静期。
     */
    async request(db: Db, actor: Actor, buyerRef: string, input: { amount: string; limits: ExchangeLimits; now?: Date }) {
      const now = input.now ?? new Date();
      const amount = parseAmount(decimal.parse(input.amount));
      if (amount <= 0n) throw new DomainError("INVALID_STATE", "amount must be positive");
      if ((await exchangePaused(db)).paused) throw new DomainError("EXCHANGE_PAUSED", "exchange is paused");
      const payout = await payoutState(db, buyerRef, now);
      if (!payout) throw new DomainError("INVALID_STATE", "bind a payout address first");
      if (payout.pending) throw new DomainError("EXCHANGE_ON_HOLD", "a payout address change is pending", { until: payout.pending.effectiveAt });
      const l = input.limits;
      if (amount < parseAmount(l.minimum)) throw new DomainError("EXCHANGE_LIMIT", `minimum is ${l.minimum}`, { limit: "minimum", value: l.minimum });
      if (amount > parseAmount(l.perTx)) throw new DomainError("EXCHANGE_LIMIT", `at most ${l.perTx} per exchange`, { limit: "perTx", value: l.perTx });
      const since = new Date(now.getTime() - 86400_000);
      if ((await exchangedSince(db, since, buyerRef)) + amount > parseAmount(l.perUserDay)) {
        throw new DomainError("EXCHANGE_LIMIT", `at most ${l.perUserDay} per 24 hours`, { limit: "perUserDay", value: l.perUserDay });
      }
      if ((await exchangedSince(db, since)) + amount > parseAmount(l.platformDay)) {
        throw new DomainError("EXCHANGE_LIMIT", "the platform's 24-hour total is reached; try again later", { limit: "platformDay" });
      }
      const balance = spendable(await readBalance(db, acct.available(buyerRef)));
      if (amount > balance) throw new DomainError("INSUFFICIENT_MAOCOIN", "not enough Maocoin", { available: formatAmount(balance) });
      const exchangeId = newId("exc");
      const r = await kernel.commit(
        db,
        eventInput(actor, EXCHANGE_STREAM, exchangeId, 0, "MaocoinExchangeRequested", { exchangeId, buyerRef, amount: formatAmount(amount) }, { private: { address: payout.address } }),
      );
      return { exchangeId, amount: formatAmount(amount), address: payout.address, seq: r.event.seq };
    },

    /** 签名服务：链上确认成功 */
    async settle(db: Db, exchangeId: string, txSignature: string) {
      const x = await getExchange(db, exchangeId);
      if (!x) throw new DomainError("NOT_FOUND", "exchange not found");
      if (x.status !== "requested") return { duplicate: true };
      await kernel.commit(db, eventInput(system, EXCHANGE_STREAM, exchangeId, 1, "MaocoinExchangeSettled", { exchangeId, txSignature }));
      return { duplicate: false };
    },

    /** 签名服务：确认没有发出，退回预留 */
    async fail(db: Db, exchangeId: string, reason: string) {
      const x = await getExchange(db, exchangeId);
      if (!x) throw new DomainError("NOT_FOUND", "exchange not found");
      if (x.status !== "requested") return { duplicate: true };
      await kernel.commit(db, eventInput(system, EXCHANGE_STREAM, exchangeId, 1, "MaocoinExchangeFailed", { exchangeId, reason: reason.slice(0, 200) }));
      return { duplicate: false };
    },

    async pause(db: Db, actor: Actor, reason: string) {
      const s = await exchangePaused(db);
      if (s.paused) return { changed: false };
      const v = (await loadStream(db, CONTROL_STREAM, "global")).length;
      await kernel.commit(db, eventInput(actor, CONTROL_STREAM, "global", v, "ExchangePaused", { reason: reason.slice(0, 200) }));
      return { changed: true };
    },

    async resume(db: Db, actor: Actor, note?: string) {
      if (actor.kind !== "admin") throw new DomainError("FORBIDDEN", "only an admin can resume the exchange");
      const s = await exchangePaused(db);
      if (!s.paused) return { changed: false };
      const v = (await loadStream(db, CONTROL_STREAM, "global")).length;
      await kernel.commit(db, eventInput(actor, CONTROL_STREAM, "global", v, "ExchangeResumed", note ? { note } : {}));
      return { changed: true };
    },
  };
}

export const EXCHANGE_VIEWS = ["payout_addresses_view", "exchanges_view", "exchange_control_view"] as const;

const addrOf = (priv: Record<string, unknown> | null) => {
  const a = priv?.address;
  if (typeof a !== "string") throw new Error("payout event without private address");
  return a;
};

export const exchangeProjectors: Record<string, Projector> = {
  async PayoutAddressBound(tx, e, priv) {
    await tx.query(
      `INSERT INTO payout_addresses_view (buyer_ref, address, wallet, bound_at, updated_seq) VALUES ($1, $2, $3, $4, $5)`,
      [e.public.buyerRef, addrOf(priv), e.public.wallet, e.occurredAt, e.seq],
    );
  },
  async PayoutAddressChangeRequested(tx, e, priv) {
    // 先把已到期的更换落定，再登记新的
    await tx.query(
      `UPDATE payout_addresses_view SET address = pending_address, wallet = pending_wallet, bound_at = pending_effective_at
        WHERE buyer_ref = $1 AND pending_address IS NOT NULL AND pending_effective_at <= $2`,
      [e.public.buyerRef, e.occurredAt],
    );
    await tx.query(
      `UPDATE payout_addresses_view SET pending_address = $2, pending_wallet = $3, pending_effective_at = $4, updated_seq = $5 WHERE buyer_ref = $1`,
      [e.public.buyerRef, addrOf(priv), e.public.wallet, e.public.effectiveAt, e.seq],
    );
  },
  async PayoutAddressChangeCancelled(tx, e) {
    await tx.query(
      `UPDATE payout_addresses_view SET pending_address = NULL, pending_wallet = NULL, pending_effective_at = NULL, updated_seq = $2 WHERE buyer_ref = $1`,
      [e.public.buyerRef, e.seq],
    );
  },
  async MaocoinExchangeRequested(tx, e, priv) {
    await tx.query(
      `INSERT INTO exchanges_view (exchange_id, buyer_ref, amount, address, status, requested_at, updated_seq) VALUES ($1, $2, $3, $4, 'requested', $5, $6)`,
      [e.public.exchangeId, e.public.buyerRef, e.public.amount, addrOf(priv), e.occurredAt, e.seq],
    );
  },
  async MaocoinExchangeSettled(tx, e) {
    await tx.query(`UPDATE exchanges_view SET status = 'settled', tx_signature = $2, resolved_at = $3, updated_seq = $4 WHERE exchange_id = $1`, [
      e.public.exchangeId,
      e.public.txSignature ?? null,
      e.occurredAt,
      e.seq,
    ]);
  },
  async MaocoinExchangeFailed(tx, e) {
    await tx.query(`UPDATE exchanges_view SET status = 'failed', reason = $2, resolved_at = $3, updated_seq = $4 WHERE exchange_id = $1`, [
      e.public.exchangeId,
      e.public.reason ?? null,
      e.occurredAt,
      e.seq,
    ]);
  },
  async ExchangePaused(tx, e) {
    await tx.query(
      `INSERT INTO exchange_control_view (id, paused, reason, changed_at, changed_by, updated_seq) VALUES (1, true, $1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET paused = true, reason = $1, changed_at = $2, changed_by = $3, updated_seq = $4`,
      [e.public.reason, e.occurredAt, `${e.actor.kind}:${e.actor.id}`, e.seq],
    );
  },
  async ExchangeResumed(tx, e) {
    await tx.query(
      `INSERT INTO exchange_control_view (id, paused, reason, changed_at, changed_by, updated_seq) VALUES (1, false, NULL, $1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET paused = false, reason = NULL, changed_at = $1, changed_by = $2, updated_seq = $3`,
      [e.occurredAt, `${e.actor.kind}:${e.actor.id}`, e.seq],
    );
  },
};
