import { domainKernel, listSettlements, settleable, settlementCommands } from "@maollar/domain";
import { formatAmount, parseAmount, tierAt, tierUpperBound } from "@maollar/shared";
import { z } from "zod/v4";
import { defineOperation, type OpContext } from "../protocol/registry.js";

/**
 * 平台后台用的只读查询：待审核队列、商家和商品列表、全部订单、账本余额和应付款。
 * 写操作（审核、退款、邀请）沿用各自的业务接口，后台不另开后门；结算登记走核心记账规则 SettlementPaid。
 */

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const j = <T>(v: unknown) => (typeof v === "string" ? JSON.parse(v) : v) as T;
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const pick = (t: Record<string, string>) => t.zh ?? t.en ?? Object.values(t)[0] ?? "";

/** 账户余额 = 已入账贷方 − 已入账借方；另给出预留中的金额 */
async function balances(ctx: OpContext, where: string, params: unknown[] = []) {
  const { rows } = await ctx.db().query<Record<string, string>>(
    `SELECT a.code, a.asset, b.credits_posted, b.debits_posted, b.credits_pending, b.debits_pending
       FROM ledger_accounts a LEFT JOIN ledger_balances b ON b.account = a.code WHERE ${where} ORDER BY a.code`,
    params,
  );
  return rows.map((r) => ({
    account: r.code!,
    asset: r.asset!,
    posted: formatAmount(parseAmount(String(r.credits_posted ?? "0")) - parseAmount(String(r.debits_posted ?? "0"))),
    pending: formatAmount(parseAmount(String(r.credits_pending ?? "0")) - parseAmount(String(r.debits_pending ?? "0"))),
  }));
}

const balanceOut = z.object({ account: z.string(), asset: z.string(), posted: z.string(), pending: z.string() });

export const adminOverview = defineOperation({
  id: "admin.overview",
  kind: "query",
  audience: ["admin"],
  summary: { en: "Back-office overview: review queues, order counts, GMV tier and the platform's ledger accounts.", zh: "后台总览：待审核数量、订单数量、GMV 档位和平台账户余额。" },
  input: z.object({}),
  output: z.object({
    suppliers: z.record(z.string(), z.number()),
    products: z.record(z.string(), z.number()),
    orders: z.record(z.string(), z.number()),
    gmv: z.object({ progressUsd: z.string(), tier: z.number(), tierEndsAtUsd: z.string() }),
    accounts: z.array(balanceOut),
    logSize: z.number(),
  }),
  async handler(_input, ctx) {
    const count = async (table: string) => {
      const { rows } = await ctx.db().query<{ status: string; n: string }>(`SELECT status, count(*)::text AS n FROM ${table} GROUP BY status`);
      return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
    };
    const { rows: g } = await ctx.db().query<{ progress: string }>("SELECT progress FROM gmv_state WHERE id = 1");
    const progress = parseAmount(String(g[0]?.progress ?? "0"));
    const tier = tierAt(progress);
    const { rows: log } = await ctx.db().query<{ n: string }>("SELECT count(*)::text AS n FROM events");
    return {
      suppliers: await count("suppliers_view"),
      products: await count("products_view"),
      // after_sale：有未处理售后申请的订单数（不是订单状态，后台角标用）
      orders: {
        ...(await count("orders_view")),
        after_sale: Number((await ctx.db().query<{ n: string }>("SELECT count(*)::text AS n FROM orders_view WHERE after_sale->>'status' = 'open'")).rows[0]!.n),
      },
      gmv: { progressUsd: formatAmount(progress), tier, tierEndsAtUsd: formatAmount(tierUpperBound(tier)) },
      // 平台自己的账户：基金、经营预算、利润（恒为 0）、收款清算、外部对手方
      accounts: await balances(ctx, "a.code NOT LIKE '%:supplier:%' AND a.code NOT LIKE '%:buyer:%' AND a.code NOT LIKE '%:carrier:%' AND a.asset <> 'MAOCOIN'"),
      logSize: Number(log[0]?.n ?? 0),
    };
  },
});

export const adminSuppliers = defineOperation({
  id: "admin.suppliers",
  kind: "query",
  audience: ["admin"],
  summary: { en: "Suppliers, optionally by status (submitted = waiting for review).", zh: "商家列表，可按状态筛选（submitted 为待审核）。" },
  input: z.object({ status: z.string().max(20).optional() }),
  output: z.object({
    items: z.array(
      z.object({
        supplierId: id,
        status: z.string(),
        companyName: z.string().nullable(),
        companyNameEn: z.string().nullable(),
        location: z.string(),
        attestedAt: z.string().nullable(),
        products: z.number(),
      }),
    ),
  }),
  async handler(input, ctx) {
    const { rows } = await ctx.db().query<Record<string, unknown>>(
      `SELECT s.*, (SELECT count(*) FROM products_view p WHERE p.supplier_id = s.id)::int AS products
         FROM suppliers_view s WHERE ($1::text IS NULL OR s.status = $1) ORDER BY s.updated_seq DESC LIMIT 200`,
      [input.status ?? null],
    );
    return {
      items: rows.map((s) => ({
        supplierId: String(s.id),
        status: String(s.status),
        companyName: (s.company_name as string) ?? null,
        companyNameEn: (s.company_name_en as string) ?? null,
        location: [s.province, s.city].filter(Boolean).join(" "),
        attestedAt: iso(j<{ at?: string } | null>(s.attestation)?.at),
        products: Number(s.products),
      })),
    };
  },
});

export const adminProducts = defineOperation({
  id: "admin.products",
  kind: "query",
  audience: ["admin"],
  summary: { en: "Products, optionally by status (attested = waiting for review).", zh: "商品列表，可按状态筛选（attested 为待审核）。" },
  input: z.object({ status: z.string().max(20).optional(), supplierId: id.optional() }),
  output: z.object({
    items: z.array(
      z.object({ productId: id, status: z.string(), title: z.string(), category: z.string(), supplierId: id, supplierName: z.string().nullable(), attestedAt: z.string().nullable() }),
    ),
  }),
  async handler(input, ctx) {
    const { rows } = await ctx.db().query<Record<string, unknown>>(
      `SELECT p.id, p.status, p.title, p.category, p.supplier_id, p.attestation, s.company_name
         FROM products_view p LEFT JOIN suppliers_view s ON s.id = p.supplier_id
        WHERE ($1::text IS NULL OR p.status = $1) AND ($2::text IS NULL OR p.supplier_id = $2)
        ORDER BY p.updated_seq DESC LIMIT 200`,
      [input.status ?? null, input.supplierId ?? null],
    );
    return {
      items: rows.map((p) => ({
        productId: String(p.id),
        status: String(p.status),
        title: pick(j<Record<string, string>>(p.title)),
        category: String(p.category),
        supplierId: String(p.supplier_id),
        supplierName: (p.company_name as string) ?? null,
        attestedAt: iso(j<{ at?: string } | null>(p.attestation)?.at),
      })),
    };
  },
});

export const adminOrders = defineOperation({
  id: "admin.orders",
  kind: "query",
  audience: ["admin"],
  summary: { en: "All orders, newest first, optionally by status (status after_sale = orders with an open after-sales request).", zh: "全部订单，最新的在前，可按状态筛选（after_sale 表示有未处理售后申请的订单）。" },
  input: z.object({ status: z.string().max(20).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }),
  output: z.object({
    items: z.array(
      z.object({ orderId: id, status: z.string(), market: z.string(), totalUsd: z.string(), refundedUsd: z.string(), suppliers: z.number(), placedAt: z.string(), afterSaleOpen: z.boolean() }),
    ),
  }),
  async handler(input, ctx) {
    const { rows } = await ctx.db().query<Record<string, unknown>>(
      `SELECT o.id, o.status, o.market, o.totals, o.refunds, o.placed_at, coalesce(o.after_sale->>'status', '') = 'open' AS after_sale_open,
              (SELECT count(*) FROM order_suppliers s WHERE s.order_id = o.id)::int AS suppliers
         FROM orders_view o
        WHERE ($1::text IS NULL OR ($1 = 'after_sale' AND coalesce(o.after_sale->>'status', '') = 'open') OR o.status = $1)
        ORDER BY o.updated_seq DESC LIMIT $2`,
      [input.status ?? null, input.limit],
    );
    return {
      items: rows.map((o) => ({
        orderId: String(o.id),
        status: String(o.status),
        market: String(o.market),
        totalUsd: String(j<{ totalUsd: string }>(o.totals).totalUsd),
        refundedUsd: formatAmount(j<{ amountUsd: string }[]>(o.refunds ?? []).reduce((t, r) => t + parseAmount(String(r.amountUsd)), 0n)),
        suppliers: Number(o.suppliers),
        placedAt: iso(o.placed_at)!,
        afterSaleOpen: Boolean(o.after_sale_open),
      })),
    };
  },
});

export const adminPayables = defineOperation({
  id: "admin.payables",
  kind: "query",
  audience: ["admin"],
  summary: { en: "What the platform owes each supplier and carrier (posted and pending).", zh: "平台应付给各商家和物流商的金额（已入账和预留中）。" },
  input: z.object({}),
  output: z.object({
    items: z.array(
      balanceOut.extend({
        party: z.string(),
        name: z.string().nullable(),
        held: z.string().describe("Owed for orders not yet confirmed delivered: not payable yet"),
        payableNow: z.string().describe("What can be paid now (delivered orders only)"),
      }),
    ),
  }),
  async handler(_input, ctx) {
    const rows = await balances(ctx, "(a.code LIKE '%:supplier:%:payable' OR a.code LIKE '%:carrier:%:payable')");
    const ids = rows.map((r) => r.account.split(":")[2]!);
    const { rows: names } = await ctx.db().query<{ id: string; company_name: string | null }>("SELECT id, company_name FROM suppliers_view WHERE id = ANY($1)", [ids]);
    const nameOf = new Map(names.map((n) => [n.id, n.company_name]));
    const items = [];
    for (const r of rows) {
      const [, kind, party] = r.account.split(":");
      const s = await settleable(ctx.db(), r.account);
      items.push({
        ...r,
        party: `${kind}:${party}`,
        name: kind === "carrier" ? party!.toUpperCase() : (nameOf.get(party!) ?? null),
        held: formatAmount(s.held),
        payableNow: formatAmount(s.payable),
      });
    }
    return { items };
  },
});

export const adminSearchMisses = defineOperation({
  id: "admin.searchMisses",
  kind: "query",
  audience: ["admin"],
  summary: { en: "Searches that found nothing, most frequent first (phrase and language only).", zh: "没有搜到结果的搜索词，按次数排序（只记词和语言）。" },
  input: z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }),
  output: z.object({ items: z.array(z.object({ phrase: z.string(), lang: z.string(), count: z.number().int(), firstAt: z.string(), lastAt: z.string() })) }),
  async handler(input, ctx) {
    const { rows } = await ctx
      .db()
      .query<Record<string, unknown>>("SELECT phrase, lang, count, first_at, last_at FROM search_misses ORDER BY count DESC, last_at DESC LIMIT $1", [input.limit]);
    return {
      items: rows.map((r) => ({ phrase: String(r.phrase), lang: String(r.lang), count: Number(r.count), firstAt: iso(r.first_at) ?? "", lastAt: iso(r.last_at) ?? "" })),
    };
  },
});

const decimal = z.string().regex(/^\d+(\.\d{1,2})?$/);

export const settlementsRecord = defineOperation({
  id: "settlements.record",
  kind: "command",
  audience: ["admin"],
  summary: {
    en: "Record a payout already made outside the platform (bank or Airwallex) to a supplier or carrier. Only the part owed for delivered orders can be paid. Append-only; the bank reference stays private.",
    zh: "登记已经在线下（银行或 Airwallex）付给商家或物流商的款项。只能付已确认收货订单的那部分。只追加；银行流水号只存私密部分。",
  },
  input: z
    .object({
      supplierId: id.optional(),
      carrier: z.string().regex(/^[a-z0-9]{2,20}$/).optional(),
      currency: z.enum(["CNY", "USD"]),
      amount: decimal,
      usdSpent: decimal.optional().describe("Required for CNY: the US dollars actually spent"),
      provider: z.string().max(32).optional(),
      reference: z.string().max(100).optional(),
      note: z.string().max(300).optional(),
    })
    .refine((x) => Boolean(x.supplierId) !== Boolean(x.carrier), "exactly one of supplierId or carrier"),
  output: z.object({ batchId: z.string(), seq: z.number().int() }),
  handler: (input, ctx) =>
    settlementCommands(domainKernel).record(
      ctx.db(),
      ctx.actor!,
      { ...(input.supplierId ? { supplierId: input.supplierId } : { carrier: input.carrier! }), currency: input.currency, amount: input.amount, usdSpent: input.usdSpent, provider: input.provider, reference: input.reference, note: input.note },
      { idempotencyKey: ctx.idempotencyKey },
    ),
});

export const settlementsList = defineOperation({
  id: "settlements.list",
  kind: "query",
  audience: ["admin"],
  summary: { en: "Payouts recorded so far, newest first.", zh: "已登记的结算付款，最新的在前。" },
  input: z.object({}),
  output: z.object({
    items: z.array(
      z.object({
        seq: z.number(),
        at: z.string(),
        batchId: z.string(),
        party: z.string(),
        currency: z.string(),
        amount: z.string(),
        usdSpent: z.string().nullable(),
        provider: z.string().nullable(),
        reference: z.string().nullable(),
        note: z.string().nullable(),
        by: z.string(),
      }),
    ),
  }),
  handler: async (_input, ctx) => ({ items: await listSettlements(ctx.db()) }),
});

export const ADMIN_OPERATIONS = [adminOverview, adminSuppliers, adminProducts, adminOrders, adminPayables, adminSearchMisses, settlementsRecord, settlementsList] as const;
