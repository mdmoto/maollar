import type { Actor } from "@maollar/core";
import { AFTER_SALE_DAYS, anyShippingRule, autoConfirmAt, REFUND_REASONS, autoConfirmDeliveries, domainKernel, MARKETS, orderCommands, pick, refundOrder, shippingCommands, shippingEstimates } from "@maollar/domain";
import { z } from "zod/v4";
import { noticeAgentOrder } from "../auth/notices.js";
import { ownerOf } from "../files/service.js";
import { adminNotifier } from "../payments/notify.js";
import { applyStripePayment, dismissFailure, reconcileRefunds } from "../payments/stripe-payments.js";
import { ApiError, defineOperation, type OpContext } from "../protocol/registry.js";

/**
 * 运费模板、下单、付款、发货、确认收货、退款。
 * 买家本人或持 orders.place 授权的 AI 可以下单和生成付款页（付款由买家本人完成）；
 * 商家本人或持 orders.fulfil 授权的 AI 可以查看自己的订单和登记发货。
 */

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const market = z.enum(MARKETS).describe("Destination country: US, TH or SA");
const items = z.array(z.object({ skuId: id, qty: z.number().int().min(1).max(100000) })).min(1).max(100);
const seqOut = { seq: z.number().int() };
const orders = (ctx: OpContext) => orderCommands(domainKernel, ctx.services.fx, ctx.services.carriers ?? undefined);
const key = (ctx: OpContext) => ({ idempotencyKey: ctx.idempotencyKey });
const parse = <T>(v: unknown) => (typeof v === "string" ? JSON.parse(v) : v) as T;
/** 付款页上运费那一行的名字 */
const SHIPPING_WORD: Record<string, { days: string; plain: string }> = {
  en: { days: "Shipping ({min}–{max} days)", plain: "Shipping" },
  th: { days: "ค่าส่ง ({min}–{max} วัน)", plain: "ค่าส่ง" },
  ar: { days: "الشحن ({min}–{max} يومًا)", plain: "الشحن" },
  zh: { days: "运费（{min}–{max} 天）", plain: "运费" },
};

// ---------- 运费模板 ----------

const decimal = z.string().regex(/^\d+(\.\d{1,8})?$/);
const ruleIn = z.object({
  currency: z.enum(["CNY", "USD"]),
  firstWeightKg: decimal,
  firstPrice: decimal,
  stepWeightKg: decimal,
  stepPrice: decimal,
  handlingDays: z.number().int().min(0).max(60),
  transitDaysMin: z.number().int().min(1).max(90),
  transitDaysMax: z.number().int().min(1).max(120),
  carrier: z.string().max(100).optional(),
});

const platformIn = z.object({ mode: z.literal("platform"), carrier: z.enum(["4px"]), handlingDays: z.number().int().min(0).max(60) });

export const supplierSetShipping = defineOperation({
  id: "supplier.setShipping",
  kind: "command",
  audience: ["supplier", "agent"],
  scope: "catalog.write",
  summary: {
    en: "How this supplier ships to a destination: either its own cost table (first weight + price, then per step), or the platform's 4PX logistics ({mode:'platform', carrier:'4px'}) priced live. Buyers pay the cost plus the payment fee, nothing more.",
    zh: "设置发往某国的物流：商家自己的运费表（首重加续重），或平台的 4PX 物流（实时报价）。买家支付成本加支付手续费，不加价。",
  },
  input: z.object({ supplierId: id, market, rule: z.union([platformIn, ruleIn]) }),
  output: z.object(seqOut),
  handler: (input, ctx) => shippingCommands(domainKernel).declare(ctx.db(), ctx.actor!, { ...input, rule: anyShippingRule.parse(input.rule) }, key(ctx)),
});

export const supplierRemoveShipping = defineOperation({
  id: "supplier.removeShipping",
  kind: "command",
  audience: ["supplier", "agent"],
  scope: "catalog.write",
  summary: { en: "Stop shipping to a destination.", zh: "停止发往某国。" },
  input: z.object({ supplierId: id, market }),
  output: z.object(seqOut),
  handler: (input, ctx) => shippingCommands(domainKernel).remove(ctx.db(), ctx.actor!, input, key(ctx)),
});

// ---------- 产品页的大致运费 ----------

export const catalogShippingEstimate = defineOperation({
  id: "catalog.shippingEstimate",
  kind: "query",
  audience: ["public"],
  summary: {
    en: "Approximate shipping for one unit of a variant to each destination (price range and days). The exact amount is computed from the address at order time.",
    zh: "单件商品发往各国的大致运费（价格区间和天数）。准确运费在下单时按地址计算。",
  },
  input: z.object({ skuId: id, market: z.enum(MARKETS).optional().describe("Only this destination (faster)") }),
  output: z.object({
    skuId: z.string(),
    weightKg: z.string(),
    estimates: z.array(z.object({ market: z.string(), minUsd: z.string(), maxUsd: z.string(), etaDays: z.object({ min: z.number(), max: z.number() }), mode: z.string(), routes: z.number(), estimated: z.boolean().describe("True when the amount comes from reference rates rather than a live carrier quote") })),
  }),
  handler: (input, ctx) => shippingEstimates(ctx.db(), ctx.services.fx, input.skuId, ctx.services.carriers ?? undefined, input.market),
});

// ---------- 下单 ----------

const routeChoice = z
  .array(z.object({ supplierId: id, route: z.string().min(1).max(100) }))
  .max(50)
  .describe("Optional delivery choice per supplier, taken from shippingOptions in orders.quote. Without it the cheapest route is used.");
const quoteOut = z.object({
  market: z.string(),
  lines: z.array(z.record(z.string(), z.unknown())),
  shipping: z.array(z.record(z.string(), z.unknown())),
  shippingOptions: z.array(
    z.object({
      supplierId: z.string(),
      options: z.array(z.object({ route: z.string(), tier: z.enum(["economy", "standard", "express"]), priceUsd: z.string(), etaDays: z.object({ min: z.number(), max: z.number() }) })),
    }),
  ),
  totals: z.object({ itemsUsd: z.string(), shippingUsd: z.string(), totalUsd: z.string() }),
});

export const ordersQuote = defineOperation({
  id: "orders.quote",
  kind: "query",
  audience: ["public"],
  summary: {
    en: "Price a basket for a destination: zero-profit item prices, shipping at cost plus payment fee, delivery estimate per supplier. shippingOptions lists the delivery speeds the buyer can choose (economy is cheapest, express is fastest); pass a choice back as shipping to price it, and to orders.place to order it. Ask the buyer when speed matters. GET with ?items=[{\"skuId\":…,\"qty\":…}]&market=US",
    zh: "按目的地计算购物篮：零利润商品价、运费成本加支付手续费、各商家的送达时间。shippingOptions 是买家可选的配送速度（economy 最便宜，express 最快）；把选择作为 shipping 传回来即按它报价，下单时同样传给 orders.place。",
  },
  input: z.object({
    items: z.preprocess((v) => (typeof v === "string" ? JSON.parse(v) : v), items),
    market,
    postalCode: z.string().max(20).optional(),
    shipping: z.preprocess((v) => (typeof v === "string" ? JSON.parse(v) : v), routeChoice).optional(),
  }),
  output: quoteOut,
  handler: (input, ctx) => orders(ctx).quote(ctx.db(), input) as never,
});

const shipTo = z.object({
  name: z.string().min(1).max(200),
  line1: z.string().min(1).max(300),
  line2: z.string().max(300).optional(),
  city: z.string().min(1).max(100),
  region: z.string().max(100).optional(),
  postalCode: z.string().max(20).optional(),
  country: market,
  phone: z.string().max(50).optional(),
  email: z.email().optional(),
});

export const ordersPlace = defineOperation({
  id: "orders.place",
  kind: "command",
  audience: ["buyer", "agent"],
  scope: "orders.place",
  summary: {
    en: "Place an order. Prices are recomputed on the server; pass the buyer's delivery choice as shipping (from orders.quote), otherwise the cheapest route is used. The address stays private. An agent must stay within the buyer's limits for its mandate, and the buyer is e-mailed at once. Payment is completed by the buyer (payments.checkout).",
    zh: "下单。价格在服务端重新计算；买家选的配送速度作为 shipping 传入（来自 orders.quote），不传就用最便宜的线路。地址只存私密部分。AI 下单不得超过买家给这张凭证设的额度，并会立即邮件通知买家。付款由买家本人完成（payments.checkout）。",
  },
  input: z.object({ items, shipTo, shipping: routeChoice.optional() }),
  output: z.object({ orderId: id, totals: z.object({ itemsUsd: z.string(), shippingUsd: z.string(), totalUsd: z.string() }), ...seqOut }),
  async handler(input, ctx) {
    const r = await orders(ctx).place(ctx.db(), ctx.actor!, input as never, key(ctx));
    const a = ctx.actor!;
    // AI 下单：马上通知买家本人去确认、付款（发信失败不影响下单）
    if (a.kind === "agent" && a.mandateId && a.onBehalfOf?.startsWith("buyer:")) {
      await noticeAgentOrder(ctx, { buyerRef: a.onBehalfOf.slice(6), mandateId: a.mandateId, orderId: r.orderId, totalUsd: r.totals.totalUsd }).catch((e) =>
        console.warn(JSON.stringify({ job: "agent-order-notice", orderId: r.orderId, error: String(e) })),
      );
    }
    return r;
  },
});

/** 谁能看订单：买家本人（及其 AI）、订单上的商家（及其 AI）、管理员 */
async function canSee(ctx: OpContext, orderId: string): Promise<{ order: Record<string, unknown>; asSupplier: string | null }> {
  const actor = ctx.actor as Actor;
  const { rows } = await ctx.db().query<Record<string, unknown>>("SELECT * FROM orders_view WHERE id = $1", [orderId]);
  const order = rows[0];
  if (!order) throw new ApiError(404, "NOT_FOUND", "order not found");
  if (actor.kind === "admin") return { order, asSupplier: null };
  const principal = actor.kind === "agent" ? actor.onBehalfOf ?? "" : `${actor.kind}:${actor.id}`;
  if (principal === `buyer:${order.buyer_ref}`) return { order, asSupplier: null };
  if (principal.startsWith("supplier:")) {
    const supplierId = principal.slice(9);
    const { rows: s } = await ctx.db().query("SELECT 1 FROM order_suppliers WHERE order_id = $1 AND supplier_id = $2", [orderId, supplierId]);
    if (s.length) return { order, asSupplier: supplierId };
  }
  throw new ApiError(404, "NOT_FOUND", "order not found");
}

type AfterSaleRow = {
  requestId: string;
  status: "open" | "closed";
  reason: string;
  amountUsd: string;
  photos: string[];
  requestSeq: number;
  at: string;
  answers: { supplierId: string; stance: string; seq: number; at: string }[];
  outcome: string | null;
  closeSeq?: number;
  closedAt?: string;
};

/** 售后申请：说明文字、商家意见、处理说明从私密部分读，只给买家（及其 AI）、相关商家、管理员 */
async function afterSaleOf(ctx: OpContext, order: Record<string, unknown>, asSupplier: string | null) {
  const a = parse<AfterSaleRow | null>(order.after_sale);
  if (!a) return null;
  const answers = asSupplier ? a.answers.filter((x) => x.supplierId === asSupplier) : a.answers;
  const seqs = [a.requestSeq, ...answers.map((x) => x.seq), ...(a.closeSeq ? [a.closeSeq] : [])];
  const { rows } = await ctx.db().query<{ seq: string | number; payload: unknown }>("SELECT seq, payload FROM event_private WHERE seq = ANY($1::bigint[])", [seqs]);
  const priv = new Map(rows.map((r) => [Number(r.seq), parse<Record<string, unknown> | null>(r.payload) ?? {}]));
  const text = (seq: number | undefined, k: string) => (seq !== undefined && typeof priv.get(seq)?.[k] === "string" ? String(priv.get(seq)![k]) : null);
  return {
    requestId: a.requestId,
    status: a.status,
    reason: a.reason,
    amountUsd: a.amountUsd,
    description: text(a.requestSeq, "description"),
    photos: a.photos ?? [],
    at: a.at,
    answers: answers.map((x) => ({ supplierId: x.supplierId, stance: x.stance, note: text(x.seq, "note"), at: x.at })),
    outcome: a.outcome,
    note: text(a.closeSeq, "note"),
    closedAt: a.closedAt ?? null,
  };
}

function present(order: Record<string, unknown>, contact: unknown, asSupplier: string | null) {
  const lines = parse<{ supplierId: string }[]>(order.lines);
  const shipping = parse<{ supplierId: string }[]>(order.shipping);
  const shipments = parse<{ supplierId: string }[]>(order.shipments);
  // 商家只看到自己的明细
  const mine = <T extends { supplierId: string }>(xs: T[]) => (asSupplier ? xs.filter((x) => x.supplierId === asSupplier) : xs);
  return {
    orderId: String(order.id),
    status: String(order.status),
    market: String(order.market),
    lines: mine(lines),
    shipping: mine(shipping),
    shipments: mine(shipments),
    totals: asSupplier ? null : parse(order.totals),
    payment: asSupplier ? null : parse(order.payment),
    refunds: asSupplier ? [] : parse(order.refunds),
    shipTo: (parse<{ shipTo?: unknown }>(contact)?.shipTo ?? null) as unknown,
    placedAt: new Date(order.placed_at as string).toISOString(),
    /** 已全部发货、买家还没确认时：系统会在这个时间自动确认收货 */
    autoConfirmAt:
      order.status === "shipped" && parse<{ status?: string } | null>(order.after_sale)?.status !== "open"
        ? (autoConfirmAt({ shipping: shipping as never, shipments: shipments as never })?.toISOString() ?? null)
        : null,
    deliveredAt: order.delivered_at ? new Date(order.delivered_at as string).toISOString() : null,
    afterSaleUntil: order.delivered_at ? new Date(new Date(order.delivered_at as string).getTime() + AFTER_SALE_DAYS * 86_400_000).toISOString() : null,
    afterSale: null as Awaited<ReturnType<typeof afterSaleOf>>,
  };
}

const orderOut = z.object({
  orderId: id,
  status: z.string(),
  market: z.string(),
  lines: z.array(z.unknown()),
  shipping: z.array(z.unknown()),
  shipments: z.array(z.unknown()),
  totals: z.unknown(),
  payment: z.unknown(),
  refunds: z.unknown(),
  shipTo: z.unknown(),
  placedAt: z.string(),
  autoConfirmAt: z.string().nullable(),
  deliveredAt: z.string().nullable(),
  /** 确认收货后，售后期截止时间（之后不能再申请售后） */
  afterSaleUntil: z.string().nullable(),
  afterSale: z
    .object({
      requestId: z.string(),
      status: z.enum(["open", "closed"]),
      reason: z.string(),
      amountUsd: z.string(),
      description: z.string().nullable(),
      photos: z.array(z.string()),
      at: z.string(),
      answers: z.array(z.object({ supplierId: z.string(), stance: z.string(), note: z.string().nullable(), at: z.string() })),
      outcome: z.string().nullable(),
      note: z.string().nullable(),
      closedAt: z.string().nullable(),
    })
    .nullable(),
});

export const ordersGet = defineOperation({
  id: "orders.get",
  kind: "query",
  audience: ["buyer", "supplier", "admin", "agent"],
  scope: ["orders.place", "orders.fulfil"],
  summary: { en: "An order. Suppliers see only their own lines and the delivery address.", zh: "订单详情。商家只看到自己的明细和收货地址。" },
  input: z.object({ orderId: id }),
  output: orderOut,
  async handler(input, ctx) {
    const { order, asSupplier } = await canSee(ctx, input.orderId);
    const { rows } = await ctx.db().query<{ contact: unknown }>("SELECT contact FROM order_contacts WHERE order_id = $1", [input.orderId]);
    return { ...present(order, rows[0]?.contact ?? null, asSupplier), afterSale: await afterSaleOf(ctx, order, asSupplier) };
  },
});

export const ordersListMine = defineOperation({
  id: "orders.listMine",
  kind: "query",
  audience: ["buyer", "agent"],
  scope: "orders.place",
  summary: { en: "The buyer's orders, newest first.", zh: "买家的订单，最新的在前。" },
  input: z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }),
  output: z.object({ items: z.array(z.object({ orderId: id, status: z.string(), totalUsd: z.string(), placedAt: z.string() })) }),
  async handler(input, ctx) {
    const actor = ctx.actor!;
    const buyerRef = actor.kind === "buyer" ? actor.id : actor.onBehalfOf?.startsWith("buyer:") ? actor.onBehalfOf.slice(6) : null;
    if (!buyerRef) throw new ApiError(403, "FORBIDDEN", "buyers only");
    const { rows } = await ctx.db().query<Record<string, unknown>>("SELECT id, status, totals, placed_at FROM orders_view WHERE buyer_ref = $1 ORDER BY updated_seq DESC LIMIT $2", [buyerRef, input.limit]);
    return { items: rows.map((r) => ({ orderId: String(r.id), status: String(r.status), totalUsd: String(parse<{ totalUsd: string }>(r.totals).totalUsd), placedAt: new Date(r.placed_at as string).toISOString() })) };
  },
});

export const ordersListForSupplier = defineOperation({
  id: "orders.listForSupplier",
  kind: "query",
  audience: ["supplier", "agent"],
  scope: "orders.fulfil",
  summary: { en: "Orders containing this supplier's products; status=paid lists what needs shipping.", zh: "包含本商家商品的订单；status=paid 即待发货。" },
  input: z.object({ supplierId: id, status: z.enum(["paid", "shipped", "delivered", "refunded", "placed", "cancelled"]).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }),
  output: z.object({ items: z.array(z.object({ orderId: id, status: z.string(), market: z.string(), placedAt: z.string() })) }),
  async handler(input, ctx) {
    const actor = ctx.actor!;
    const own = (actor.kind === "supplier" && actor.id === input.supplierId) || (actor.kind === "agent" && actor.onBehalfOf === `supplier:${input.supplierId}`);
    if (!own) throw new ApiError(403, "FORBIDDEN", "not acting for this supplier");
    const { rows } = await ctx.db().query<Record<string, unknown>>(
      `SELECT o.id, o.status, o.market, o.placed_at FROM orders_view o JOIN order_suppliers s ON s.order_id = o.id
        WHERE s.supplier_id = $1 AND ($2::text IS NULL OR o.status = $2) ORDER BY o.updated_seq DESC LIMIT $3`,
      [input.supplierId, input.status ?? null, input.limit],
    );
    return { items: rows.map((r) => ({ orderId: String(r.id), status: String(r.status), market: String(r.market), placedAt: new Date(r.placed_at as string).toISOString() })) };
  },
});

export const ordersCancel = defineOperation({
  id: "orders.cancel",
  kind: "command",
  audience: ["buyer"],
  summary: { en: "Cancel an unpaid order.", zh: "取消未付款的订单。" },
  input: z.object({ orderId: id }),
  output: z.object(seqOut),
  handler: (input, ctx) => orders(ctx).cancel(ctx.db(), ctx.actor!, input, key(ctx)),
});

export const ordersMarkShipped = defineOperation({
  id: "orders.markShipped",
  kind: "command",
  audience: ["supplier", "agent"],
  scope: "orders.fulfil",
  summary: { en: "Record that this supplier's part of the order has shipped, with carrier and tracking number.", zh: "登记本商家的部分已发货，附物流公司和单号。" },
  input: z.object({ orderId: id, supplierId: id, carrier: z.string().min(1).max(100), trackingNumber: z.string().min(1).max(100) }),
  output: z.object(seqOut),
  handler: (input, ctx) => orders(ctx).markShipped(ctx.db(), ctx.actor!, input, key(ctx)),
});

export const ordersConfirmDelivery = defineOperation({
  id: "orders.confirmDelivery",
  kind: "command",
  audience: ["buyer"],
  summary: { en: "The buyer confirms delivery; this releases the Maocoin reward.", zh: "买家确认收货，解冻 Maocoin 奖励。" },
  input: z.object({ orderId: id }),
  output: z.object(seqOut),
  handler: (input, ctx) => orders(ctx).confirmDelivery(ctx.db(), ctx.actor!, input, key(ctx)),
});

// ---------- 付款与退款 ----------

export const paymentsCheckout = defineOperation({
  id: "payments.checkout",
  kind: "command",
  idempotency: "none",
  audience: ["buyer", "agent"],
  scope: "orders.place",
  summary: {
    en: "Get the payment page for an order. An agent can fetch it, but the buyer pays there in person.",
    zh: "获取订单的付款页面。AI 可以获取，但必须由买家本人在页面上付款。",
  },
  input: z.object({ orderId: id, lang: z.string().max(10).optional().describe("Language for item names on the payment page, e.g. en, th, ar") }),
  output: z.object({ url: z.string(), sessionId: z.string() }),
  async handler(input, ctx) {
    const stripe = ctx.services.stripe;
    if (!stripe) throw new ApiError(503, "PAYMENTS_UNAVAILABLE", "payments are not configured yet");
    const { order } = await canSee(ctx, input.orderId);
    if (ctx.actor!.kind !== "admin" && !(ctx.actor!.kind === "buyer" || ctx.actor!.onBehalfOf === `buyer:${order.buyer_ref}`)) {
      throw new ApiError(403, "FORBIDDEN", "only the buyer pays");
    }
    if (order.status !== "placed") throw new ApiError(409, "INVALID_STATE", `order is ${order.status}`);
    const lines = parse<{ skuId: string; unitPriceUsd: string; qty: number }[]>(order.lines);
    const shipping = parse<{ supplierId: string; priceUsd: string; etaDays?: { min: number; max: number } }[]>(order.shipping);
    const { rows } = await ctx.db().query<{ contact: unknown }>("SELECT contact FROM order_contacts WHERE order_id = $1", [input.orderId]);
    const email = parse<{ shipTo?: { email?: string } }>(rows[0]?.contact)?.shipTo?.email;
    // 付款页上显示商品名和规格（买家的语言），不显示规格编号
    const lang = (input.lang ?? "en").toLowerCase();
    const { rows: names } = await ctx.db().query<{ id: string; title: unknown; attributes: unknown }>(
      "SELECT s.id, p.title, s.attributes FROM skus_view s JOIN products_view p ON p.id = s.product_id WHERE s.id = ANY($1::text[])",
      [lines.map((l) => l.skuId)],
    );
    const nameOf = (skuId: string) => {
      const r = names.find((n) => n.id === skuId);
      if (!r) return `MaoMall ${skuId}`;
      const title = pick(parse<Record<string, string>>(r.title), lang);
      const option = Object.values(parse<Record<string, unknown>>(r.attributes) ?? {})
        .filter((v) => typeof v === "string" && v)
        .join(" / ");
      return (option ? `${title} — ${option}` : title).slice(0, 250) || `MaoMall ${skuId}`;
    };
    const shipWord = SHIPPING_WORD[lang.split("-")[0]!] ?? SHIPPING_WORD.en!;
    return stripe.createCheckout({
      orderId: input.orderId,
      lines: lines.map((l) => ({ name: nameOf(l.skuId), unitPriceUsd: l.unitPriceUsd, qty: l.qty })),
      shipping: shipping.map((s) => ({
        name: s.etaDays ? shipWord.days.replace("{min}", String(s.etaDays.min)).replace("{max}", String(s.etaDays.max)) : shipWord.plain,
        priceUsd: s.priceUsd,
      })),
      email,
    });
  },
});

export const ordersRefund = defineOperation({
  id: "orders.refund",
  kind: "command",
  audience: ["admin"],
  summary: {
    en: "Refund after deciding who is at fault (docs/03): records the refund in the ledger, then refunds the buyer through the payment provider.",
    zh: "判定责任后退款（规则见 docs/03）：先记账，再通过支付渠道退给买家。",
  },
  input: z.object({
    orderId: id,
    amountUsd: z.string().regex(/^\d+(\.\d{1,2})?$/),
    liability: z.enum(["buyer", "supplier", "platform"]),
    unconditionalPromise: z.boolean().optional(),
    supplierId: id.optional(),
    reason: z.string().max(200).optional(),
    confirmRepeat: z.boolean().optional().describe("Needed to refund again the same amount and liability within 10 minutes (guards against double clicks)"),
  }),
  output: z.object({ seq: z.number().int(), toBuyerUsd: z.string(), providerRefund: z.object({ refundId: z.string(), status: z.string() }).nullable() }),
  async handler(input, ctx) {
    const stripe = ctx.services.stripe;
    const { order } = await canSee(ctx, input.orderId);
    const payment = parse<{ provider: string; providerRef: string | null } | null>(order.payment);
    // 防误操作：10 分钟内同一订单、同样金额和责任方的退款，必须明确确认才再退（2026-12-26 预览环境连点退了 4 次）
    // 同一个幂等键的重发（例如超时后重试）不算重复退款，交给内核返回原结果
    const replay = ctx.idempotencyKey
      ? (await ctx.db().query("SELECT 1 FROM events WHERE idempotency_scope = $1 AND idempotency_key = $2", [`${ctx.actor!.kind}:${ctx.actor!.id}`, ctx.idempotencyKey])).rows.length > 0
      : false;
    if (!input.confirmRepeat && !replay) {
      const recent = parse<{ at: string; amountUsd: string; liability: string }[]>(order.refunds ?? []).find(
        (x) => x.liability === input.liability && Number(x.amountUsd) === Number(input.amountUsd) && Date.now() - Date.parse(x.at) < 10 * 60_000,
      );
      if (recent) {
        throw new ApiError(409, "DUPLICATE_REFUND", `the same refund (${input.amountUsd} USD, ${input.liability}) was made at ${recent.at}; send confirmRepeat: true if you really mean to refund again`);
      }
    }
    const { confirmRepeat: _repeat, ...refundInput } = input;
    const r = await refundOrder(ctx.db(), domainKernel, ctx.actor!, refundInput, key(ctx));
    // 有未结束的售后申请：退款即处理结果，申请记为已退款（失败不影响退款，管理员可再驳回或买家撤回）
    const open = parse<{ requestId: string; status: string } | null>(order.after_sale);
    if (open?.status === "open") {
      await orders(ctx)
        .closeRefundRequest(ctx.db(), ctx.actor!, { orderId: input.orderId, requestId: open.requestId, outcome: "refunded", ...(input.reason ? { note: input.reason } : {}) }, { idempotencyKey: `${key(ctx).idempotencyKey ?? r.seq}:close` })
        .catch((e) => console.error(JSON.stringify({ closeRequestAfterRefund: input.orderId, error: (e as Error).message })));
    }
    if (!payment || payment.provider !== "stripe" || !payment.providerRef || !stripe || r.toBuyerUsd === "0.00000000") return { seq: r.seq, toBuyerUsd: r.toBuyerUsd, providerRefund: null };
    try {
      const refund = await stripe.refund(payment.providerRef, r.toBuyerUsd, `refund-${r.seq}`);
      return { seq: r.seq, toBuyerUsd: r.toBuyerUsd, providerRefund: refund };
    } catch (e) {
      // 账已记、钱未退：用同一幂等键重试即可（docs/07 B18 对账任务）
      throw new ApiError(502, "PROVIDER_REFUND_FAILED", `ledger updated but Stripe refund failed; retry with the same Idempotency-Key`, { seq: r.seq, error: (e as Error).message });
    }
  },
});

export const paymentsReconcile = defineOperation({
  id: "payments.reconcile",
  kind: "command",
  idempotency: "none",
  audience: ["admin"],
  summary: {
    en: "Check an unpaid order against the payment provider and record the payment if it went through (when a payment notification was lost or failed).",
    zh: "向支付渠道核对一笔未付款的订单：如果其实已经付款成功（付款通知丢了或处理失败），就把这笔付款记进账本；已取消的订单找到付款则整笔退回。",
  },
  input: z.object({ orderId: id }),
  output: z.object({ found: z.boolean(), recorded: z.boolean(), paymentRef: z.string().nullable(), code: z.string().optional(), message: z.string().optional() }),
  async handler(input, ctx) {
    const stripe = ctx.services.stripe;
    if (!stripe) throw new ApiError(503, "PAYMENTS_UNAVAILABLE", "payments are not configured");
    const { order } = await canSee(ctx, input.orderId);
    // 已取消的订单也查：付款通知丢了的话，找到付款会自动整笔退回（不入账）
    if (order.status !== "placed" && order.status !== "cancelled") return { found: true, recorded: false, paymentRef: null, code: "INVALID_STATE", message: `order is ${order.status}` };
    const pi = await stripe.findOrderPayment(input.orderId);
    if (!pi) return { found: false, recorded: false, paymentRef: null };
    const r = await applyStripePayment(ctx.db(), stripe, pi, undefined, adminNotifier(ctx.services));
    if (!r.ok) return { found: true, recorded: false, paymentRef: pi, code: r.code, message: r.message };
    // 找到了但不入账（订单已取消等）：已自动退回
    if (r.ignored) return { found: true, recorded: false, paymentRef: pi, code: "AUTO_REFUNDED", message: String(r.ignored) };
    return { found: true, recorded: true, paymentRef: pi };
  },
});

export const paymentsFailures = defineOperation({
  id: "payments.failures",
  kind: "query",
  audience: ["admin"],
  summary: {
    en: "Open payment alerts: notifications that could not be recorded, duplicate payments refunded automatically, refunds that do not match Stripe.",
    zh: "未处理的付款提醒：没能入账的付款通知、自动退回的付款（重复付款、订单取消后才到的付款）、和 Stripe 对不上的退款。",
  },
  input: z.object({}),
  output: z.object({
    items: z.array(z.object({ paymentRef: z.string(), orderId: z.string().nullable(), code: z.string(), message: z.string(), attempts: z.number().int(), firstAt: z.string(), lastAt: z.string() })),
  }),
  async handler(_input, ctx) {
    const { rows } = await ctx.db().query<{ payment_ref: string; order_id: string | null; code: string; message: string; attempts: number; first_at: string; last_at: string }>(
      "SELECT payment_ref, order_id, code, message, attempts, first_at, last_at FROM webhook_failures WHERE resolved_at IS NULL ORDER BY last_at DESC LIMIT 100",
    );
    return {
      items: rows.map((r) => ({ paymentRef: r.payment_ref, orderId: r.order_id, code: r.code, message: r.message, attempts: Number(r.attempts), firstAt: new Date(r.first_at).toISOString(), lastAt: new Date(r.last_at).toISOString() })),
    };
  },
});

export const paymentsReconcileRefunds = defineOperation({
  id: "payments.reconcileRefunds",
  kind: "command",
  idempotency: "none",
  audience: ["admin"],
  summary: {
    en: "Compare refunds recorded in the ledger with refunds actually made at Stripe; refund any shortfall (also runs daily). dryRun only lists differences.",
    zh: "比对账本里记的退款和 Stripe 上实际退的钱，少退的补退差额（每天也会自动跑）。dryRun 只列出差异。",
  },
  input: z.object({ dryRun: z.boolean().optional() }),
  output: z.object({
    checked: z.number(),
    items: z.array(z.object({ orderId: z.string(), ledgerCents: z.number(), stripeCents: z.number(), action: z.string(), detail: z.string().optional() })),
  }),
  async handler(input, ctx) {
    const stripe = ctx.services.stripe;
    if (!stripe) throw new ApiError(503, "PAYMENTS_UNAVAILABLE", "Stripe is not configured");
    return reconcileRefunds(ctx.db(), stripe, { dryRun: input.dryRun ?? false, notify: adminNotifier(ctx.services) });
  },
});

export const paymentsDismiss = defineOperation({
  id: "payments.dismiss",
  kind: "command",
  idempotency: "none",
  audience: ["admin"],
  summary: { en: "Mark an informational payment alert (automatic refund) as seen.", zh: "把提醒类的付款记录（自动退回、补退）标为已看过。" },
  input: z.object({ paymentRef: z.string().min(1).max(200) }),
  output: z.object({ ok: z.literal(true) }),
  async handler(input, ctx) {
    // 只有不需要处理的提醒能直接标掉；没入账、退款不符这类必须先处理
    const { rows } = await ctx.db().query<{ code: string }>("SELECT code FROM webhook_failures WHERE payment_ref = $1 AND resolved_at IS NULL", [input.paymentRef]);
    if (!rows[0]) throw new ApiError(404, "NOT_FOUND", "no open alert with that reference");
    if (rows[0].code !== "AUTO_REFUNDED") throw new ApiError(409, "INVALID_STATE", "this alert needs handling first; it clears itself once resolved");
    await dismissFailure(ctx.db(), input.paymentRef);
    return { ok: true as const };
  },
});

const sha = z.string().regex(/^[0-9a-f]{64}$/);

export const ordersRequestRefund = defineOperation({
  id: "orders.requestRefund",
  kind: "command",
  audience: ["buyer"],
  summary: {
    en: `Ask for a refund (after-sales request): reason, amount, what happened and up to 6 photos (upload them first). Possible once paid, and up to ${AFTER_SALE_DAYS} days after delivery is confirmed. While open, delivery is not confirmed automatically. The platform decides who is responsible and refunds or explains why not.`,
    zh: `申请售后（退款）：原因、金额、情况说明，最多 6 张照片（先上传）。付款后即可申请，确认收货后 ${AFTER_SALE_DAYS} 天内仍可申请。申请期间不会自动确认收货。由平台判定责任，退款或说明不退的理由。`,
  },
  input: z.object({
    orderId: id,
    reason: z.enum(REFUND_REASONS),
    amountUsd: z.string().regex(/^\d+(\.\d{1,2})?$/),
    description: z.string().trim().min(5).max(2000),
    photos: z.array(sha).max(6).optional(),
  }),
  output: z.object({ requestId: z.string(), seq: z.number().int() }),
  async handler(input, ctx) {
    // 照片必须是买家自己上传的图片
    if (input.photos?.length) {
      const { rows } = await ctx.db().query<{ sha256: string }>(
        "SELECT f.sha256 FROM files f JOIN file_owners o ON o.sha256 = f.sha256 AND o.owner = $2 WHERE f.sha256 = ANY($1::text[]) AND f.mime LIKE 'image/%'",
        [input.photos, ownerOf(ctx.actor!)],
      );
      if (rows.length !== new Set(input.photos).size) throw new ApiError(400, "INVALID_INPUT", "upload the photos first (images only)");
    }
    const r = await orders(ctx).requestRefund(ctx.db(), ctx.actor!, input, key(ctx));
    await adminNotifier(ctx.services)(
      `猫楽商城：订单 ${input.orderId} 有新的售后申请`,
      `买家申请退款 ${input.amountUsd} 美元（原因：${input.reason}）。\n说明：${input.description}\n请到后台「订单与退款」处理。`,
    ).catch(() => {});
    return r;
  },
});

export const ordersAnswerRefundRequest = defineOperation({
  id: "orders.answerRefundRequest",
  kind: "command",
  audience: ["supplier", "agent"],
  scope: "orders.fulfil",
  summary: {
    en: "Supplier's view on an after-sales request: accept, or dispute with a note. The platform makes the final decision.",
    zh: "商家对售后申请表态：同意，或有异议并说明。最终由平台判定。",
  },
  input: z.object({ orderId: id, requestId: id, supplierId: id, stance: z.enum(["accept", "dispute"]), note: z.string().trim().max(2000).optional() }),
  output: z.object({ seq: z.number().int() }),
  handler: (input, ctx) => orders(ctx).answerRefundRequest(ctx.db(), ctx.actor!, input, key(ctx)),
});

export const ordersWithdrawRefundRequest = defineOperation({
  id: "orders.withdrawRefundRequest",
  kind: "command",
  audience: ["buyer"],
  summary: { en: "Withdraw your open after-sales request.", zh: "撤回自己未结束的售后申请。" },
  input: z.object({ orderId: id, requestId: id }),
  output: z.object({ seq: z.number().int() }),
  handler: (input, ctx) => orders(ctx).closeRefundRequest(ctx.db(), ctx.actor!, { ...input, outcome: "withdrawn" }, key(ctx)),
});

export const ordersRejectRefundRequest = defineOperation({
  id: "orders.rejectRefundRequest",
  kind: "command",
  audience: ["admin"],
  summary: {
    en: "Turn down an after-sales request with a reason the buyer will see. To refund instead, use orders.refund, which closes the request.",
    zh: "驳回售后申请，理由买家能看到。要退款就用 orders.refund，退款后申请自动结束。",
  },
  input: z.object({ orderId: id, requestId: id, note: z.string().trim().min(5).max(2000) }),
  output: z.object({ seq: z.number().int() }),
  handler: (input, ctx) => orders(ctx).closeRefundRequest(ctx.db(), ctx.actor!, { ...input, outcome: "rejected" }, key(ctx)),
});

export const ordersAutoConfirm = defineOperation({
  id: "orders.autoConfirm",
  kind: "command",
  idempotency: "none",
  audience: ["admin"],
  summary: {
    en: "Confirm delivery for shipped orders past their latest arrival date plus 7 days (also runs daily). dryRun lists them without confirming; asOf (dryRun only) previews a future time.",
    zh: "到期自动确认收货（最晚到达日 + 7 天，每天也会自动跑）。dryRun 只列出不确认；asOf（仅 dryRun）预览某个时间点会确认哪些。",
  },
  input: z.object({ dryRun: z.boolean().optional(), asOf: z.iso.datetime().optional() }),
  output: z.object({
    checked: z.number(),
    due: z.array(z.object({ orderId: z.string(), dueAt: z.string() })),
    confirmed: z.array(z.string()),
    failed: z.array(z.object({ orderId: z.string(), error: z.string() })),
  }),
  async handler(input, ctx) {
    if (input.asOf && !input.dryRun) throw new ApiError(400, "INVALID_INPUT", "asOf is only allowed with dryRun");
    return autoConfirmDeliveries(ctx.db(), domainKernel, { dryRun: input.dryRun ?? false, ...(input.asOf ? { now: new Date(input.asOf) } : {}) });
  },
});

export const COMMERCE_OPERATIONS = [
  catalogShippingEstimate,
  supplierSetShipping,
  supplierRemoveShipping,
  ordersQuote,
  ordersPlace,
  ordersGet,
  ordersListMine,
  ordersListForSupplier,
  ordersCancel,
  ordersMarkShipped,
  ordersConfirmDelivery,
  paymentsCheckout,
  ordersRefund,
  paymentsReconcile,
  paymentsFailures,
  ordersAutoConfirm,
  paymentsReconcileRefunds,
  paymentsDismiss,
  ordersRequestRefund,
  ordersAnswerRefundRequest,
  ordersWithdrawRefundRequest,
  ordersRejectRefundRequest,
] as const;
