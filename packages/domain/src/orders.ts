import type { Actor, Db, Projector, Sql } from "@maollar/core";
import { formatAmount, parseAmount, type Amount } from "@maollar/shared";
import { z } from "zod";
import { DomainError, eventInput, id, loadStream, newId, requireAdmin, usd, decimal, type CommandOptions } from "./common.js";
import type { DomainKernel } from "./kernel.js";
import type { Fact, FxProvider } from "./product.js";
import { rateCache } from "./product.js";
import { combineDims, dbCachedQuoter, deliveryChoices, MARKETS, packageDimsCm, packageWeightKg, REFERENCE_DESTINATIONS, REFERENCE_ROUTE, shippingOptions, shippingRuleFor, type CarrierQuoter, type DeliveryOption, type Market, type ParcelDims } from "./shipping.js";
import { checkMandateLimits } from "./mandate.js";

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
    /** 运费付给谁：supplier（商家自己发货）或 carrier:4px（平台物流） */
    payee: z.string().regex(/^(supplier|carrier:[a-z0-9]{2,20})$/).optional(),
    route: z.string().max(100).optional(),
    weightKg: decimal,
    currency: z.string().length(3),
    cost: decimal,
    costUsd: usd,
    priceUsd: usd,
    etaDays: z.object({ min: z.number().int(), max: z.number().int() }).strict(),
  })
  .strict();

/** 售后原因：没收到、破损、发错、与描述不符、缺件、不想要了、其他 */
export const REFUND_REASONS = ["not_received", "damaged", "wrong_item", "not_as_described", "missing_parts", "changed_mind", "other"] as const;
export type RefundReason = (typeof REFUND_REASONS)[number];
/**
 * 售后期：确认收货后多少天内还能申请售后。期间这笔订单的应付不能结算（docs/03：确认收货并过售后期后进入结算）。
 * 15 天是暂定值，和结算周期（docs/07 A8）一起由负责人定。
 */
export const AFTER_SALE_DAYS = 15;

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
  /** 买家申请售后（退款）。文字说明和照片哈希只进私密部分 */
  RefundRequested: z.object({ orderId: id, requestId: id, reason: z.enum(REFUND_REASONS), amountUsd: usd }).strict(),
  /** 商家对售后申请的意见：同意退款或有异议（说明在私密部分）；最终由平台判定 */
  RefundRequestAnswered: z.object({ orderId: id, requestId: id, supplierId: id, stance: z.enum(["accept", "dispute"]) }).strict(),
  /** 售后申请结束：已退款、平台驳回或买家撤回（说明在私密部分） */
  RefundRequestClosed: z.object({ orderId: id, requestId: id, outcome: z.enum(["refunded", "rejected", "withdrawn"]) }).strict(),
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
  deliveredAt: string | null;
  /** 当前（或最近一次）售后申请 */
  request: { requestId: string; open: boolean; amountUsd: Amount } | null;
};

export function evolveOrder(events: readonly { type: string; public: Record<string, unknown>; streamVersion: number; occurredAt?: string }[]): OrderState {
  const s: OrderState = { version: 0, status: "none", buyerRef: null, placed: null, shippedBy: new Set(), refundedUsd: 0n, capturedUsd: 0n, deliveredAt: null, request: null };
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
        s.deliveredAt = e.occurredAt ?? null;
        break;
      case "RefundRequested":
        s.request = { requestId: String(p.requestId), open: true, amountUsd: parseAmount(String(p.amountUsd)) };
        break;
      case "RefundRequestClosed":
        if (s.request && s.request.requestId === p.requestId) s.request.open = false;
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
export async function quoteOrder(
  db: Sql,
  fx: FxProvider,
  input: {
    items: { skuId: string; qty: number }[];
    market: Market;
    postalCode?: string | undefined;
    city?: string | undefined;
    state?: string | undefined;
    /** 买家选的线路（每个商家一条）；不选就用最便宜的 */
    shipping?: { supplierId: string; route: string }[] | undefined;
  },
  live?: CarrierQuoter,
  /** 下单时为 true：选的线路已经没有了就报错，不悄悄换成别的价格 */
  strictChoice = false,
) {
  if (!input.items.length) throw new DomainError("INCOMPLETE", "no items");
  // 平台物流的报价走数据库缓存（24 小时），购物车和下单看到的是同一个价
  const carriers = live ? dbCachedQuoter(db, live) : undefined;
  const rates = rateCache(fx);
  const lines: z.infer<typeof line>[] = [];
  const dims = new Map<string, ParcelDims | null>();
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
    const facts = parse<Fact[]>(r.facts);
    const weightKg = packageWeightKg(facts);
    if (!price || !weightKg) throw new DomainError("NOT_FOUND", `sku ${item.skuId} is not for sale`);
    dims.set(item.skuId, packageDimsCm(facts));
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
  const choices: { supplierId: string; options: DeliveryOption[] }[] = [];
  for (const supplierId of [...new Set(lines.map((l) => l.supplierId))]) {
    const rule = await shippingRuleFor(db, supplierId, input.market);
    if (!rule) throw new DomainError("INCOMPLETE", `supplier ${supplierId} does not ship to ${input.market}`, { supplierId, market: input.market });
    const mine = lines.filter((l) => l.supplierId === supplierId);
    const weight = mine.reduce((w, l) => w + parseAmount(l.weightKg) * BigInt(l.qty), 0n);
    // 包裹尺寸：每件都有长宽高时才估，否则交给物流商按默认尺寸算
    const sized = mine.map((l) => ({ dims: dims.get(l.skuId) ?? null, qty: l.qty }));
    const dimsCm = sized.every((x) => x.dims) ? combineDims(sized as { dims: ParcelDims; qty: number }[]) : undefined;
    const quotes = await shippingOptions(
      rule,
      { market: input.market, weightKg: formatAmount(weight), dimsCm, postalCode: input.postalCode, city: input.city, state: input.state },
      { rate: rates, carriers },
    );
    // 买家选了线路就用它（任何可用线路都行），否则取最便宜的
    const wanted = input.shipping?.find((c) => c.supplierId === supplierId)?.route;
    let best = quotes[0]!;
    if (wanted) {
      const hit = quotes.find((x) => x.route === wanted);
      if (hit) best = hit;
      else if (strictChoice) throw new DomainError("INCOMPLETE", `shipping route ${wanted} is no longer available for this parcel; get a new quote`, { route: wanted });
    }
    choices.push({ supplierId, options: deliveryChoices(quotes) });
    shipping.push({
      supplierId,
      payee: best.payee,
      route: best.route,
      weightKg: formatAmount(weight),
      currency: best.currency,
      cost: best.cost,
      costUsd: best.costUsd,
      priceUsd: best.priceUsd,
      etaDays: best.etaDays,
    });
  }

  const itemsUsd = lines.reduce((t, l) => t + parseAmount(l.lineTotalUsd), 0n);
  const shippingUsd = shipping.reduce((t, s) => t + parseAmount(s.priceUsd), 0n);
  return {
    market: input.market,
    lines,
    shipping,
    /** 每个商家可选的配送速度（只有一条时不用选） */
    shippingOptions: choices,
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
  const carriers = new Map<string, { carrier: string; currency: string; amount: Amount; amountUsd: Amount }>();
  for (const s of placed.shipping) {
    if (s.payee?.startsWith("carrier:")) {
      const carrier = s.payee.slice(8);
      const k = `${carrier}:${s.currency}`;
      const cur = carriers.get(k) ?? { carrier, currency: s.currency, amount: 0n, amountUsd: 0n };
      cur.amount += parseAmount(s.cost);
      cur.amountUsd += parseAmount(s.costUsd);
      carriers.set(k, cur);
    } else add(s.supplierId, s.currency, parseAmount(s.cost), parseAmount(s.costUsd));
  }
  const shape = <T extends { currency: string; amount: Amount; amountUsd: Amount }>(x: T, key: Record<string, string>) =>
    x.currency === "USD"
      ? { ...key, amountUsd: formatAmount(x.amountUsd) }
      : { ...key, currency: x.currency as "CNY", amount: formatAmount(x.amount), amountUsd: formatAmount(x.amountUsd) };
  return {
    payables: [...acc.values()].map((x) => shape(x, { supplierId: x.supplierId })) as { supplierId: string; amountUsd: string; currency?: "CNY"; amount?: string }[],
    carrierPayables: [...carriers.values()].map((x) => shape(x, { carrier: x.carrier })) as { carrier: string; amountUsd: string; currency?: "CNY"; amount?: string }[],
  };
}

/** 自动确认收货：最晚到达日之后再等几天（负责人 2026-12-25 定为 7 天） */
export const AUTO_CONFIRM_GRACE_DAYS = 7;
const DAY_MS = 86_400_000;

/**
 * 什么时候自动确认收货：最后一个商家发货的时间 + 选中线路的最长天数 + 7 天。
 * 从发货日起算（线路天数里含了备货天数，对买家略宽松）；没有全部发货时返回 null。
 */
export function autoConfirmAt(order: { shipping: { supplierId: string; etaDays?: { max: number } }[]; shipments: { supplierId: string; at?: string }[] }): Date | null {
  if (!order.shipping.length || !order.shipping.every((s) => order.shipments.some((x) => x.supplierId === s.supplierId))) return null;
  const lastShip = Math.max(...order.shipments.map((x) => (x.at ? Date.parse(x.at) : NaN)));
  if (!Number.isFinite(lastShip)) return null;
  const etaMax = Math.max(...order.shipping.map((s) => s.etaDays?.max ?? 0));
  return new Date(lastShip + (etaMax + AUTO_CONFIRM_GRACE_DAYS) * DAY_MS);
}

/**
 * 每日任务：到期仍未确认的已发货订单，由系统确认收货（释放 Maocoin、开始结算）。
 * dryRun 只列出，不提交；asOf 只在 dryRun 时可用，用来预览某个时间点会确认哪些。
 */
export async function autoConfirmDeliveries(
  db: Db,
  kernel: DomainKernel,
  opts: { now?: Date; dryRun?: boolean; limit?: number } = {},
): Promise<{ checked: number; due: { orderId: string; dueAt: string }[]; confirmed: string[]; failed: { orderId: string; error: string }[] }> {
  const now = opts.now ?? new Date();
  const { rows } = await db.query<{ id: string; shipping: unknown; shipments: unknown }>(
    // 有未结束的售后申请时不自动确认收货，等平台处理
    "SELECT id, shipping, shipments FROM orders_view WHERE status = 'shipped' AND coalesce(after_sale->>'status', '') <> 'open' ORDER BY updated_seq LIMIT $1",
    [opts.limit ?? 500],
  );
  const parse = <T>(v: unknown) => (typeof v === "string" ? JSON.parse(v) : v) as T;
  const due: { orderId: string; dueAt: string }[] = [];
  for (const r of rows) {
    const at = autoConfirmAt({ shipping: parse(r.shipping), shipments: parse(r.shipments) });
    if (at && at.getTime() <= now.getTime()) due.push({ orderId: r.id, dueAt: at.toISOString() });
  }
  const confirmed: string[] = [];
  const failed: { orderId: string; error: string }[] = [];
  if (!opts.dryRun) {
    const actor: Actor = { kind: "system", id: "auto-confirm-delivery" };
    for (const d of due) {
      try {
        const s = await getOrder(db as Sql, d.orderId);
        if (s.status !== "shipped" || s.request?.open) continue;
        await kernel.commit(db, eventInput(actor, ORDER_STREAM, d.orderId, s.version, "DeliveryConfirmed", { orderId: d.orderId }, { idempotencyKey: `auto-confirm:${d.orderId}` }));
        confirmed.push(d.orderId);
      } catch (e) {
        failed.push({ orderId: d.orderId, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  return { checked: rows.length, due, confirmed, failed };
}

export function orderCommands(kernel: DomainKernel, fx: FxProvider, carriers?: CarrierQuoter) {
  return {
    quote: (db: Sql, input: { items: { skuId: string; qty: number }[]; market: Market; postalCode?: string | undefined; shipping?: { supplierId: string; route: string }[] | undefined }) =>
      quoteOrder(db, fx, input, carriers),

    async place(
      db: Db,
      actor: Actor,
      input: { items: { skuId: string; qty: number }[]; shipTo: ShipTo; shipping?: { supplierId: string; route: string }[] | undefined },
      opts: CommandOptions = {},
    ) {
      const buyerRef = buyerOf(actor);
      const address = shipTo.parse(input.shipTo);
      const q = await quoteOrder(
        db,
        fx,
        { items: input.items, market: address.country, postalCode: address.postalCode, city: address.city, state: address.region, shipping: input.shipping },
        carriers,
        true,
      );
      // AI 替买家下单：不得超过买家给这张凭证设的额度
      await checkMandateLimits(db, actor, q.totals.totalUsd);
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

    /**
     * 买家申请售后：已付款、已发货，或确认收货后售后期内可以申请；同一时间只能有一个未结束的申请。
     * 只能买家本人申请（AI 不能代申请）。申请期间不自动确认收货，这笔订单的应付也不能结算。
     */
    async requestRefund(
      db: Db,
      actor: Actor,
      input: { orderId: string; reason: RefundReason; amountUsd: string; description: string; photos?: string[] | undefined },
      opts: CommandOptions & { now?: Date } = {},
    ) {
      const s = await getOrder(db, input.orderId);
      if (actor.kind !== "buyer" || s.buyerRef !== actor.id) throw new DomainError("FORBIDDEN", "only the buyer can ask for a refund");
      if (s.status !== "paid" && s.status !== "shipped" && s.status !== "delivered") throw new DomainError("INVALID_STATE", `order is ${s.status}`);
      if (s.status === "delivered" && s.deliveredAt) {
        const until = Date.parse(s.deliveredAt) + AFTER_SALE_DAYS * 86_400_000;
        if ((opts.now ?? new Date()).getTime() > until) throw new DomainError("INVALID_STATE", `the after-sales period of ${AFTER_SALE_DAYS} days after delivery has ended`);
      }
      if (s.request?.open) throw new DomainError("INVALID_STATE", "there is already an open request for this order");
      const amount = parseAmount(input.amountUsd);
      const left = s.capturedUsd - s.refundedUsd;
      if (amount <= 0n || amount > left) throw new DomainError("INCOMPLETE", `amount must be between 0.01 and ${formatAmount(left)} USD`);
      const requestId = newId("ras");
      const r = await kernel.commit(
        db,
        eventInput(actor, ORDER_STREAM, input.orderId, s.version, "RefundRequested", { orderId: input.orderId, requestId, reason: input.reason, amountUsd: formatAmount(amount) }, {
          ...opts,
          private: { description: input.description, photos: input.photos ?? [] },
        }),
      );
      return { requestId, seq: r.event.seq };
    },

    /** 商家对售后申请表态（同意 / 有异议），可附说明；最终由平台判定 */
    async answerRefundRequest(db: Db, actor: Actor, input: { orderId: string; requestId: string; supplierId: string; stance: "accept" | "dispute"; note?: string | undefined }, opts: CommandOptions = {}) {
      const ok = (actor.kind === "supplier" && actor.id === input.supplierId) || (actor.kind === "agent" && actor.onBehalfOf === `supplier:${input.supplierId}`);
      if (!ok) throw new DomainError("FORBIDDEN", "not acting for this supplier");
      const s = await getOrder(db, input.orderId);
      if (!s.placed!.shipping.some((x) => x.supplierId === input.supplierId)) throw new DomainError("FORBIDDEN", "supplier is not on this order");
      if (!s.request?.open || s.request.requestId !== input.requestId) throw new DomainError("INVALID_STATE", "no open request with that id");
      const r = await kernel.commit(
        db,
        eventInput(actor, ORDER_STREAM, input.orderId, s.version, "RefundRequestAnswered", { orderId: input.orderId, requestId: input.requestId, supplierId: input.supplierId, stance: input.stance }, {
          ...opts,
          ...(input.note ? { private: { note: input.note } } : {}),
        }),
      );
      return { seq: r.event.seq };
    },

    /**
     * 结束售后申请：平台驳回（管理员，需写理由）、买家撤回，或退款后由系统记为已退款。
     */
    async closeRefundRequest(db: Db, actor: Actor, input: { orderId: string; requestId: string; outcome: "refunded" | "rejected" | "withdrawn"; note?: string | undefined }, opts: CommandOptions = {}) {
      const s = await getOrder(db, input.orderId);
      if (input.outcome === "withdrawn" && (actor.kind !== "buyer" || s.buyerRef !== actor.id)) throw new DomainError("FORBIDDEN", "only the buyer can withdraw a request");
      if (input.outcome !== "withdrawn") requireAdmin(actor);
      if (input.outcome === "rejected" && !input.note?.trim()) throw new DomainError("INCOMPLETE", "say why the request is rejected; the buyer will see it");
      if (!s.request?.open || s.request.requestId !== input.requestId) throw new DomainError("INVALID_STATE", "no open request with that id");
      const r = await kernel.commit(
        db,
        eventInput(actor, ORDER_STREAM, input.orderId, s.version, "RefundRequestClosed", { orderId: input.orderId, requestId: input.requestId, outcome: input.outcome }, {
          ...opts,
          ...(input.note ? { private: { note: input.note } } : {}),
        }),
      );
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
    await touchOrder(tx, e, "status = 'delivered', delivered_at = $4", [e.occurredAt]);
  },
  async RefundRequested(tx, e, priv) {
    const p = e.public as Record<string, unknown>;
    await touchOrder(tx, e, "after_sale = $4::jsonb", [
      j({ requestId: p.requestId, status: "open", reason: p.reason, amountUsd: p.amountUsd, photos: priv?.photos ?? [], requestSeq: e.seq, at: e.occurredAt, answers: [], outcome: null }),
    ]);
  },
  async RefundRequestAnswered(tx, e) {
    const p = e.public as Record<string, unknown>;
    await touchOrder(tx, e, "after_sale = jsonb_set(after_sale, '{answers}', coalesce(after_sale->'answers', '[]'::jsonb) || jsonb_build_array($4::jsonb))", [
      j({ supplierId: p.supplierId, stance: p.stance, seq: e.seq, at: e.occurredAt }),
    ]);
  },
  async RefundRequestClosed(tx, e) {
    const p = e.public as Record<string, unknown>;
    await touchOrder(tx, e, "after_sale = after_sale || $4::jsonb", [j({ status: "closed", outcome: p.outcome, closeSeq: e.seq, closedAt: e.occurredAt })]);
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
  // 只有待付款的订单能收款。已取消的订单收到付款不入账（否则订单会变回"已付款"、商家可能发货），由接口层整笔退回（docs/07 B19）
  if (s.status !== "placed") {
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
      ...(() => {
        const p = payablesFor(placed);
        return p.carrierPayables.length ? p : { payables: p.payables };
      })(),
    } as never,
    actor: { kind: "provider", id: input.provider },
    idempotency: { scope: input.provider, key: input.idempotencyKey },
  });
  return { duplicate: r.duplicate, seq: r.event.seq };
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

/**
 * 产品页上的大致运费（负责人 2026-12-03）：按代表性目的地、单件重量，给出每个市场的价格区间和时效。
 * 平台物流取所有线路的最低到最高；商家模板最低等于最高。最终运费在下单时按实际地址计算。
 */
export async function shippingEstimates(db: Sql, fx: FxProvider, skuId: string, live?: CarrierQuoter, only?: Market) {
  const carriers = live ? dbCachedQuoter(db, live) : undefined;
  const { rows } = await db.query<Record<string, unknown>>(
    "SELECT s.supplier_id, s.facts, p.status FROM skus_view s JOIN products_view p ON p.id = s.product_id WHERE s.id = $1",
    [skuId],
  );
  const r = rows[0];
  if (!r || r.status !== "approved") throw new DomainError("NOT_FOUND", `sku ${skuId} is not for sale`);
  const facts = (typeof r.facts === "string" ? JSON.parse(r.facts) : r.facts) as Fact[];
  const weightKg = packageWeightKg(facts);
  if (!weightKg) throw new DomainError("NOT_FOUND", `sku ${skuId} has no shipping weight`);
  const dimsCm = packageDimsCm(facts) ?? undefined;
  const rates = rateCache(fx);
  type Estimate = { market: Market; minUsd: string; maxUsd: string; etaDays: { min: number; max: number }; mode: "supplier" | "platform"; routes: number; estimated: boolean };
  // 各市场同时去问物流商（实时报价每次要一两秒），只问一个市场时只算那一个
  const markets = only ? [only] : MARKETS;
  const results = await Promise.all(
    markets.map(async (market): Promise<Estimate | null> => {
    const rule = await shippingRuleFor(db, String(r.supplier_id), market);
    if (!rule) return null;
    try {
      const options = await shippingOptions(rule, { market, weightKg, dimsCm, ...REFERENCE_DESTINATIONS[market] }, { rate: rates, carriers });
      return {
        market,
        minUsd: options[0]!.priceUsd,
        maxUsd: options[options.length - 1]!.priceUsd,
        // 页面写的是"最低 $X，走最便宜的线路"：时效也用最便宜那条的（各线路时效差很多，取全部线路的最短到最长会变成 3–35 天这种没用的区间）
        etaDays: options[0]!.etaDays,
        mode: options[0]!.payee === "supplier" ? "supplier" : "platform",
        routes: options.length,
        estimated: options.every((o) => o.route === REFERENCE_ROUTE),
      };
    } catch (e) {
      if (!(e instanceof DomainError)) throw e; // 某个市场暂时报不出价就跳过，不影响其他市场
      return null;
    }
    }),
  );
  return { skuId, weightKg, estimates: results.filter((x): x is Estimate => x !== null) };
}

/**
 * 预先刷新在售商品的运费报价缓存（每天的定时任务调用）：按重量和尺寸去重，同样的包裹只问一次物流商。
 * 这样买家打开商品页时不用等物流商几秒钟的实时报价。
 */
export async function warmShippingQuotes(db: Sql, fx: FxProvider, live: CarrierQuoter, opts: { concurrency?: number; deadline?: number } = {}) {
  const { rows } = await db.query<{ id: string; facts: unknown }>(
    "SELECT s.id, s.facts FROM skus_view s JOIN products_view p ON p.id = s.product_id WHERE p.status = 'approved' ORDER BY s.id",
  );
  const seen = new Set<string>();
  const skus: string[] = [];
  for (const r of rows) {
    const facts = (typeof r.facts === "string" ? JSON.parse(r.facts) : r.facts) as Fact[];
    const key = `${packageWeightKg(facts)}|${JSON.stringify(packageDimsCm(facts))}`;
    if (seen.has(key)) continue;
    seen.add(key);
    skus.push(r.id);
  }
  let next = 0;
  let done = 0;
  await Promise.all(
    Array.from({ length: opts.concurrency ?? 3 }, async () => {
      while (next < skus.length && Date.now() < (opts.deadline ?? Number.POSITIVE_INFINITY)) {
        await shippingEstimates(db, fx, skus[next++]!, live).catch(() => undefined);
        done++;
      }
    }),
  );
  return { parcels: skus.length, warmed: done };
}
