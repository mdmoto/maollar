import type { Actor, Db, Projector, Sql } from "@maollar/core";
import { formatAmount, parseAmount, type Amount } from "@maollar/shared";
import { z } from "zod";
import { DomainError, eventInput, id, loadStream, newId, usd, decimal, type CommandOptions } from "./common.js";
import type { DomainKernel } from "./kernel.js";
import type { Fact, FxProvider } from "./product.js";
import { rateCache } from "./product.js";
import { MARKETS, packageWeightKg, quoteShipping, shippingRuleFor, type Market } from "./shipping.js";

/**
 * 订单：按下单时的价格版本固定明细和运费；收货地址等个人信息只进私密部分。
 * 人可以下单，买家授权的 AI（orders.place）也可以下单；付款始终由买家本人在付款页完成。
 * 一个订单可以包含多个商家的商品，每个商家各自发货、各自计运费。
 */

export const ORDER_STREAM = "order";

const line = z
  .object({
    lineId: id,
    productId: id,
    skuId: id,
    supplierId: id,
    qty: z.number().int().min(1).max(100_000),
    priceVersion: z.number().int().min(1),
    unitPriceUsd: usd,
    lineTotalUsd: usd,
    costCurrency: z.string().length(3),
    unitCost: decimal,
    unitCostUsd: usd,
    weightKg: decimal,
  })
  .strict();

const shippingLine = z
  .object({
    supplierId: id,
    weightKg: decimal,
    currency: z.string().length(3),
    cost: decimal,
    costUsd: usd,
    priceUsd: usd,
    etaDays: z.object({ min: z.number().int(), max: z.number().int() }).strict(),
  })
  .strict();

export const orderEvents = {
  OrderPlaced: z
    .object({
      orderId: id,
      buyerRef: id,
      market: z.enum(MARKETS),
      lines: z.array(line).min(1).max(100),
      shipping: z.array(shippingLine).min(1),
      totals: z.object({ itemsUsd: usd, shippingUsd: usd, totalUsd: usd }).strict(),
    })
    .strict(),
  OrderCancelled: z.object({ orderId: id, reasonCode: z.string().regex(/^[A-Z_]{2,40}$/) }).strict(),
  ShipmentDispatched: z.object({ orderId: id, supplierId: id, carrier: z.string().min(1).max(100) }).strict(),
};

export const shipTo = z
  .object({
    name: z.string().min(1).max(200),
    line1: z.string().min(1).max(300),
    line2: z.string().max(300).optional(),
    city: z.string().min(1).max(100),
    region: z.string().max(100).optional(),
    postalCode: z.string().max(20).optional(),
    country: z.enum(MARKETS),
    phone: z.string().max(50).optional(),
    email: z.string().email().max(200).optional(),
  })
  .strict();
export type ShipTo = z.infer<typeof shipTo>;

export type OrderStatus = "none" | "placed" | "cancelled" | "paid" | "shipped" | "delivered" | "refunded";

export type OrderState = {
  version: number;
  status: OrderStatus;
  buyerRef: string | null;
  placed: z.infer<(typeof orderEvents)["OrderPlaced"]> | null;
  shippedBy: Set<string>;
  refundedUsd: Amount;
  capturedUsd: Amount;
};

export function evolveOrder(events: readonly { type: string; public: Record<string, unknown>; streamVersion: number }[]): OrderState {
  const s: OrderState = { version: 0, status: "none", buyerRef: null, placed: null, shippedBy: new Set(), refundedUsd: 0n, capturedUsd: 0n };
  for (const e of events) {
    s.version = e.streamVersion;
    const p = e.public;
    switch (e.type) {
      case "OrderPlaced":
        s.status = "placed";
        s.placed = p as never;
        s.buyerRef = String(p.buyerRef);
        break;
      case "OrderCancelled":
        s.status = "cancelled";
        break;
      case "PaymentCaptured":
        s.status = "paid";
        s.capturedUsd = parseAmount(String(p.amountUsd));
        break;
      case "ShipmentDispatched":
        s.shippedBy.add(String(p.supplierId));
        if (s.placed && s.placed.shipping.every((x) => s.shippedBy.has(x.supplierId))) s.status = "shipped";
        break;
      case "DeliveryConfirmed":
        s.status = "delivered";
        break;
      case "PaymentRefunded":
      case "ChargebackRecorded":
        s.refundedUsd += parseAmount(String(p.amountUsd));
        if (s.refundedUsd >= s.capturedUsd) s.status = "refunded";
        break;
    }
  }
  return s;
}

export async function getOrder(db: Sql, orderId: string) {
  const s = evolveOrder(await loadStream(db, ORDER_STREAM, orderId));
  if (s.status === "none") throw new DomainError("NOT_FOUND", `order ${orderId} not found`);
  return s;
}

/** 下单的买家：本人，或持 orders.place 授权、替买家办事的 AI（授权范围由接口层检查） */
export function buyerOf(actor: Actor): string {
  if (actor.kind === "buyer") return actor.id;
  if (actor.kind === "agent" && actor.onBehalfOf?.startsWith("buyer:")) return actor.onBehalfOf.slice(6);
  throw new DomainError("FORBIDDEN", "only buyers and their agents place orders");
}

const cents = (a: Amount) => a; // 金额已是两位小数的价格

/** 报价：按当前价格版本、商家运费模板和当天汇率计算；下单时在服务端重新计算，不信任客户端金额 */
export async function quoteOrder(db: Sql, fx: FxProvider, input: { items: { skuId: string; qty: number }[]; market: Market }) {
  if (!input.items.length) throw new DomainError("INCOMPLETE", "no items");
  const rates = rateCache(fx);
  const lines: z.infer<typeof line>[] = [];
  for (const item of input.items) {
    const { rows } = await db.query<Record<string, unknown>>(
      `SELECT s.id, s.product_id, s.supplier_id, s.facts, s.cost, s.price, p.status
         FROM skus_view s JOIN products_view p ON p.id = s.product_id WHERE s.id = $1`,
      [item.skuId],
    );
    const r = rows[0];
    const parse = <T>(v: unknown) => (typeof v === "string" ? JSON.parse(v) : v) as T;
    if (!r || r.status !== "approved") throw new DomainError("NOT_FOUND", `sku ${item.skuId} is not for sale`);
    const price = parse<Record<string, string | number>>(r.price);
    const cost = parse<Record<string, string | number>>(r.cost);
    const weightKg = packageWeightKg(parse<Fact[]>(r.facts));
    if (!price || !weightKg) throw new DomainError("NOT_FOUND", `sku ${item.skuId} is not for sale`);
    if (!Number.isInteger(item.qty) || item.qty < Number(cost?.moq ?? 1)) {
      throw new DomainError("INCOMPLETE", `minimum order quantity for ${item.skuId} is ${cost?.moq ?? 1}`, { skuId: item.skuId, moq: cost?.moq });
    }
    const qty = BigInt(item.qty);
    lines.push({
      lineId: `l${lines.length + 1}`,
      productId: String(r.product_id),
      skuId: item.skuId,
      supplierId: String(r.supplier_id),
      qty: item.qty,
      priceVersion: Number(price.version),
      unitPriceUsd: String(price.priceUsd),
      lineTotalUsd: formatAmount(cents(parseAmount(String(price.priceUsd)) * qty)),
      costCurrency: String(price.costCurrency),
      unitCost: String(price.costAmount),
      unitCostUsd: String(price.costUsd),
      weightKg,
    });
  }

  const shipping: z.infer<typeof shippingLine>[] = [];
  for (const supplierId of [...new Set(lines.map((l) => l.supplierId))]) {
    const rule = await shippingRuleFor(db, supplierId, input.market);
    if (!rule) throw new DomainError("INCOMPLETE", `supplier ${supplierId} does not ship to ${input.market}`, { supplierId, market: input.market });
    const weight = lines.filter((l) => l.supplierId === supplierId).reduce((w, l) => w + parseAmount(l.weightKg) * BigInt(l.qty), 0n);
    const rate = rule.currency === "USD" ? { usdRate: "1" } : await rates(rule.currency);
    if (!rate) throw new DomainError("FX_UNAVAILABLE", `no exchange rate for ${rule.currency}`);
    const q = quoteShipping(rule, formatAmount(weight), rate);
    shipping.push({ supplierId, weightKg: formatAmount(weight), currency: q.currency, cost: q.cost, costUsd: q.costUsd, priceUsd: q.priceUsd, etaDays: q.etaDays });
  }

  const itemsUsd = lines.reduce((t, l) => t + parseAmount(l.lineTotalUsd), 0n);
  const shippingUsd = shipping.reduce((t, s) => t + parseAmount(s.priceUsd), 0n);
  return {
    market: input.market,
    lines,
    shipping,
    totals: { itemsUsd: formatAmount(itemsUsd), shippingUsd: formatAmount(shippingUsd), totalUsd: formatAmount(itemsUsd + shippingUsd) },
  };
}

/**
 * 收款时给每个商家的应付：商品成本（按价格版本的原币和折算美元）+ 运费成本；
 * 同一商家不同币种分开列。用于构造 PaymentCaptured。
 */
export function payablesFor(placed: z.infer<(typeof orderEvents)["OrderPlaced"]>) {
  const acc = new Map<string, { supplierId: string; currency: string; amount: Amount; amountUsd: Amount }>();
  const add = (supplierId: string, currency: string, amount: Amount, amountUsd: Amount) => {
    const k = `${supplierId}:${currency}`;
    const cur = acc.get(k) ?? { supplierId, currency, amount: 0n, amountUsd: 0n };
    cur.amount += amount;
    cur.amountUsd += amountUsd;
    acc.set(k, cur);
  };
  for (const l of placed.lines) {
    const q = BigInt(l.qty);
    add(l.supplierId, l.costCurrency, parseAmount(l.unitCost) * q, parseAmount(l.unitCostUsd) * q);
  }
  for (const s of placed.shipping) add(s.supplierId, s.currency, parseAmount(s.cost), parseAmount(s.costUsd));
  return [...acc.values()].map((x) =>
    x.currency === "USD"
      ? { supplierId: x.supplierId, amountUsd: formatAmount(x.amountUsd) }
      : { supplierId: x.supplierId, currency: x.currency as "CNY", amount: formatAmount(x.amount), amountUsd: formatAmount(x.amountUsd) },
  );
}

export function orderCommands(kernel: DomainKernel, fx: FxProvider) {
  return {
    quote: (db: Sql, input: { items: { skuId: string; qty: number }[]; market: Market }) => quoteOrder(db, fx, input),

    async place(db: Db, actor: Actor, input: { items: { skuId: string; qty: number }[]; shipTo: ShipTo }, opts: CommandOptions = {}) {
      const buyerRef = buyerOf(actor);
      const address = shipTo.parse(input.shipTo);
      const q = await quoteOrder(db, fx, { items: input.items, market: address.country });
      const orderId = newId("ord");
      const r = await kernel.commit(
        db,
        eventInput(actor, ORDER_STREAM, orderId, 0, "OrderPlaced", { orderId, buyerRef, market: q.market, lines: q.lines, shipping: q.shipping, totals: q.totals }, {
          ...opts,
          private: { shipTo: address },
        }),
      );
      return { orderId, totals: q.totals, seq: r.event.seq };
    },

    async cancel(db: Db, actor: Actor, input: { orderId: string }, opts: CommandOptions = {}) {
      const s = await getOrder(db, input.orderId);
      if (s.buyerRef !== buyerOf(actor) && actor.kind !== "admin") throw new DomainError("FORBIDDEN", "not your order");
      if (s.status !== "placed") throw new DomainError("INVALID_STATE", `order is ${s.status}`);
      const r = await kernel.commit(db, eventInput(actor, ORDER_STREAM, input.orderId, s.version, "OrderCancelled", { orderId: input.orderId, reasonCode: "CANCELLED_BY_BUYER" }, opts));
      return { seq: r.event.seq };
    },

    /** 商家发货：每个商家各自登记，物流单号只进私密部分（买家、该商家、管理员可见） */
    async markShipped(db: Db, actor: Actor, input: { orderId: string; supplierId: string; carrier: string; trackingNumber: string }, opts: CommandOptions = {}) {
      const ok = (actor.kind === "supplier" && actor.id === input.supplierId) || (actor.kind === "agent" && actor.onBehalfOf === `supplier:${input.supplierId}`);
      if (!ok) throw new DomainError("FORBIDDEN", "not acting for this supplier");
      const s = await getOrder(db, input.orderId);
      if (s.status !== "paid" && s.status !== "shipped") throw new DomainError("INVALID_STATE", `order is ${s.status}`);
      if (!s.placed!.shipping.some((x) => x.supplierId === input.supplierId)) throw new DomainError("FORBIDDEN", "supplier is not on this order");
      if (s.shippedBy.has(input.supplierId)) throw new DomainError("INVALID_STATE", "already marked as shipped");
      const r = await kernel.commit(
        db,
        eventInput(actor, ORDER_STREAM, input.orderId, s.version, "ShipmentDispatched", { orderId: input.orderId, supplierId: input.supplierId, carrier: input.carrier }, {
          ...opts,
          private: { trackingNumber: input.trackingNumber },
        }),
      );
      return { seq: r.event.seq };
    },

    /** 买家确认收货：解冻 Maocoin 奖励（核心记账规则 DeliveryConfirmed） */
    async confirmDelivery(db: Db, actor: Actor, input: { orderId: string }, opts: CommandOptions = {}) {
      const s = await getOrder(db, input.orderId);
      if (actor.kind !== "buyer" || s.buyerRef !== actor.id) throw new DomainError("FORBIDDEN", "only the buyer confirms delivery");
      if (s.status !== "shipped") throw new DomainError("INVALID_STATE", `order is ${s.status}`);
      const r = await kernel.commit(db, eventInput(actor, ORDER_STREAM, input.orderId, s.version, "DeliveryConfirmed", { orderId: input.orderId }, opts));
      return { seq: r.event.seq };
    },
  };
}

// ---------- 投影 ----------

const j = (v: unknown) => JSON.stringify(v ?? null);

async function touchOrder(tx: Sql, e: { seq: number; streamVersion: number; public: Record<string, unknown> }, set = "", params: unknown[] = []) {
  const sets = ["version = $2", "updated_seq = $3", set].filter(Boolean).join(", ");
  await tx.query(`UPDATE orders_view SET ${sets} WHERE id = $1`, [e.public.orderId, e.streamVersion, e.seq, ...params]);
}

export const orderProjectors: Record<string, Projector> = {
  async OrderPlaced(tx, e, priv) {
    const p = e.public as Record<string, unknown>;
    await tx.query(
      `INSERT INTO orders_view (id, buyer_ref, market, status, lines, shipping, totals, placed_by, version, updated_seq, placed_at)
       VALUES ($1, $2, $3, 'placed', $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9, $10)`,
      [p.orderId, p.buyerRef, p.market, j(p.lines), j(p.shipping), j(p.totals), j(e.actor), e.streamVersion, e.seq, e.occurredAt],
    );
    for (const s of p.shipping as { supplierId: string }[]) {
      await tx.query("INSERT INTO order_suppliers (order_id, supplier_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [p.orderId, s.supplierId]);
    }
    if (priv?.shipTo) await tx.query("INSERT INTO order_contacts (order_id, contact) VALUES ($1, $2::jsonb)", [p.orderId, j({ shipTo: priv.shipTo })]);
  },
  async OrderCancelled(tx, e) {
    await touchOrder(tx, e, "status = 'cancelled'");
  },
  async PaymentCaptured(tx, e) {
    const p = e.public as Record<string, unknown>;
    await touchOrder(tx, e, "status = 'paid', payment = $4::jsonb", [
      j({ provider: p.provider, providerRef: p.providerRef ?? null, amountUsd: p.amountUsd, providerFeeUsd: p.providerFeeUsd, seq: e.seq, at: e.occurredAt }),
    ]);
  },
  async ShipmentDispatched(tx, e, priv) {
    const p = e.public as Record<string, unknown>;
    const shipment = { supplierId: p.supplierId, carrier: p.carrier, trackingNumber: priv?.trackingNumber ?? null, at: e.occurredAt };
    await touchOrder(
      tx,
      e,
      `shipments = shipments || jsonb_build_array($4::jsonb),
       status = CASE WHEN (SELECT count(*) FROM jsonb_array_elements(shipping)) = jsonb_array_length(shipments) + 1 THEN 'shipped' ELSE status END`,
      [j(shipment)],
    );
  },
  async DeliveryConfirmed(tx, e) {
    await touchOrder(tx, e, "status = 'delivered'");
  },
  async PaymentRefunded(tx, e) {
    const p = e.public as Record<string, unknown>;
    await touchOrder(
      tx,
      e,
      `refunds = refunds || jsonb_build_array($4::jsonb),
       status = CASE WHEN (SELECT coalesce(sum((r->>'amountUsd')::numeric), 0) FROM jsonb_array_elements(refunds) r) + $5::numeric >= (payment->>'amountUsd')::numeric
                     THEN 'refunded' ELSE status END`,
      [j({ amountUsd: p.amountUsd, liability: p.liability, seq: e.seq, at: e.occurredAt }), p.amountUsd],
    );
  },
};
orderProjectors.ChargebackRecorded = orderProjectors.PaymentRefunded!;

// ---------- 收款与退款（由支付渠道回调和管理员触发） ----------

/**
 * 支付渠道确认收款后记账：按订单生成每个商家的应付；Eligible GMV 为商品金额（不含运费）。
 * 同一支付事件重复通知时由幂等键吸收；已收款的订单再次通知返回原结果。
 */
export async function captureOrder(
  db: Db,
  kernel: DomainKernel,
  input: { orderId: string; provider: string; providerRef?: string | undefined; amountUsd: string; providerFeeUsd: string; idempotencyKey: string },
) {
  const s = await getOrder(db, input.orderId);
  if (s.status !== "placed" && s.status !== "cancelled") {
    // 重复通知：交给内核的幂等检查返回原结果
    const { rows } = await db.query<{ seq: number }>("SELECT seq FROM events WHERE idempotency_scope = $1 AND idempotency_key = $2", [input.provider, input.idempotencyKey]);
    if (rows[0]) return { duplicate: true, seq: Number(rows[0].seq) };
    throw new DomainError("INVALID_STATE", `order is ${s.status}`);
  }
  const placed = s.placed!;
  const amount = parseAmount(input.amountUsd);
  const items = parseAmount(placed.totals.itemsUsd);
  const r = await kernel.commit(db, {
    streamType: ORDER_STREAM,
    streamId: input.orderId,
    expectedVersion: s.version,
    type: "PaymentCaptured",
    public: {
      orderId: input.orderId,
      buyerRef: placed.buyerRef,
      provider: input.provider,
      ...(input.providerRef ? { providerRef: input.providerRef } : {}),
      amountUsd: input.amountUsd,
      providerFeeUsd: input.providerFeeUsd,
      eligibleUsd: formatAmount(amount < items ? amount : items),
      payables: payablesFor(placed),
    } as never,
    actor: { kind: "provider", id: input.provider },
    idempotency: { scope: input.provider, key: input.idempotencyKey },
  });
  return { duplicate: r.duplicate, seq: r.event.seq, cancelledBeforePayment: s.status === "cancelled" };
}

/** 管理员判定责任后退款记账；返回应退给买家的金额，由接口层调用支付渠道实际退款 */
export async function refundOrder(
  db: Db,
  kernel: DomainKernel,
  actor: Actor,
  input: { orderId: string; amountUsd: string; liability: "buyer" | "supplier" | "platform"; unconditionalPromise?: boolean | undefined; supplierId?: string | undefined; reason?: string | undefined },
  opts: CommandOptions = {},
) {
  if (actor.kind !== "admin") throw new DomainError("FORBIDDEN", "admin only");
  if (opts.idempotencyKey) {
    // 重试（例如支付渠道退款失败后）：返回第一次的记账结果
    const { rows } = await db.query<{ seq: number | string }>("SELECT seq FROM events WHERE idempotency_scope = $1 AND idempotency_key = $2", [
      `${actor.kind}:${actor.id}`,
      opts.idempotencyKey,
    ]);
    if (rows[0]) {
      const seq = Number(rows[0].seq);
      const t = await db.query<{ amount: string }>("SELECT amount FROM ledger_transfers WHERE seq = $1 AND code = 'refund'", [seq]);
      return { seq, toBuyerUsd: formatAmount(parseAmount(String(t.rows[0]?.amount ?? "0"))), duplicate: true };
    }
  }
  const s = await getOrder(db, input.orderId);
  if (!["paid", "shipped", "delivered"].includes(s.status)) throw new DomainError("INVALID_STATE", `order is ${s.status}`);
  const { orderId, ...rest } = input;
  const r = await kernel.commit(db, eventInput(actor, ORDER_STREAM, orderId, s.version, "PaymentRefunded", { orderId, ...rest }, opts));
  const toBuyer = r.transfers.find((t) => t.code === "refund")?.amount ?? 0n;
  return { seq: r.event.seq, toBuyerUsd: formatAmount(toBuyer), duplicate: r.duplicate };
}
