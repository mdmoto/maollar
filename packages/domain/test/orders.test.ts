import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { acct, posted, readBalance, verifyLog, type Actor, type Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { formatAmount, parseAmount } from "@maollar/shared";
import { beforeEach, describe, expect, it } from "vitest";
import {
  autoConfirmDeliveries,
  listSettlements,
  settleable,
  settlementCommands,
  domainKernel,
  getOrder,
  orderCommands,
  payablesFor,
  productCommands,
  shippingCommands,
  supplierCommands,
  VIEWS,
  type DomainError,
} from "../src/index.js";

let db: PGlite & Db;
const fx = async (c: string) => (c === "CNY" ? { usdRate: "0.13812345", source: "test", at: "2026-12-04T00:00:00.000Z" } : null);
const suppliers = supplierCommands(domainKernel);
const products = productCommands(domainKernel, fx);
const shipping = shippingCommands(domainKernel);
const orders = orderCommands(domainKernel, fx);
const admin: Actor = { kind: "admin", id: "adam" };
const buyer: Actor = { kind: "buyer", id: "byr_alice" };
const address = { name: "Alice", line1: "1 Main St", city: "Austin", region: "TX", postalCode: "78701", country: "US" as const, phone: "+1 512 555 0100" };

beforeEach(async () => {
  const pg = new PGlite({ extensions: { pg_trgm } });
  for (const s of loadMigrationStatements()) await pg.exec(s);
  db = pg as PGlite & Db;
});

async function listed() {
  const { supplierId } = await suppliers.invite(db, { kind: "partner", id: "p" }, { email: "boss@factory.test" });
  const boss: Actor = { kind: "supplier", id: supplierId };
  await suppliers.join(db, boss, { supplierId });
  await suppliers.updateProfile(db, boss, { supplierId, companyName: "示例", province: "浙江", city: "义乌", categories: [] });
  await suppliers.addDocument(db, boss, { supplierId, docType: "business_license", sha256: "a".repeat(64), mime: "image/jpeg", bytes: 1, storageKey: "k" });
  await suppliers.attest(db, boss, { supplierId, contentHash: (await suppliers.attestationPreview(db, boss, supplierId)).contentHash });
  await suppliers.review(db, admin, { supplierId, decision: "approve" });
  // 运费：首重 0.5 kg 30 元，续重每 0.5 kg 10 元，处理 2 天，运输 7–12 天
  await shipping.declare(db, boss, { supplierId, market: "US", rule: { currency: "CNY", firstWeightKg: "0.5", firstPrice: "30", stepWeightKg: "0.5", stepPrice: "10", handlingDays: 2, transitDaysMin: 7, transitDaysMax: 12 } });
  const { productId } = await products.draft(db, boss, { supplierId, title: { en: "Vacuum Bottle" }, category: "home.kitchen", description: { en: "Bottle" } });
  await products.addMedia(db, boss, { productId, sha256: "c".repeat(64), mime: "image/jpeg", bytes: 1, role: "image", storageKey: "k" });
  const { skuId } = await products.declareSku(db, boss, {
    productId,
    attributes: {},
    facts: [{ key: "x:packageWeight", value: "420", unit: "GRM" }, { key: "schema:countryOfOrigin", value: "CN" }],
  });
  await products.recordCost(db, boss, { productId, skuId, currency: "CNY", amount: "72.50", moq: 1, leadTimeDays: 3 });
  await products.attest(db, boss, { productId, contentHash: (await products.attestationPreview(db, boss, productId)).contentHash });
  await products.review(db, admin, { productId, decision: "approve" });
  return { supplierId, boss, productId, skuId };
}

async function rejects(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toSatisfy((e) => (e as DomainError).code === code);
}

describe("orders", () => {
  it("quotes items at the published price and shipping at cost plus the payment fee", async () => {
    const { skuId } = await listed();
    const q = await orders.quote(db, { items: [{ skuId, qty: 2 }], market: "US" });
    // 0.84 kg → 30 + 1 × 10 = 40 元 = 5.525 美元；÷ (1 − 2.9%) → 5.69
    expect(q.shipping[0]).toMatchObject({ weightKg: "0.84000000", currency: "CNY", cost: "40.00000000", costUsd: "5.52493800", priceUsd: "5.69000000", etaDays: { min: 9, max: 14 } });
    expect(q.totals).toEqual({ itemsUsd: "24.40000000", shippingUsd: "5.69000000", totalUsd: "30.09000000" });
    await rejects(orders.quote(db, { items: [{ skuId, qty: 1 }], market: "TH" }), "INCOMPLETE");
  });

  it("keeps the address private, pays every supplier in CNY, and runs through delivery", async () => {
    const { supplierId, boss, skuId } = await listed();
    const { orderId, totals } = await orders.place(db, buyer, { items: [{ skuId, qty: 2 }], shipTo: address });
    expect(totals.totalUsd).toBe("30.09000000");
    const { rows } = await db.query<{ public: unknown }>("SELECT public FROM events WHERE type = 'OrderPlaced'");
    expect(JSON.stringify(rows)).not.toMatch(/Main St|555/);
    expect((await db.query("SELECT contact FROM order_contacts WHERE order_id = $1", [orderId])).rows).toHaveLength(1);

    // 模拟 Stripe 收款：实收 30.09 美元，手续费 1.17
    const s = await getOrder(db, orderId);
    const { payables, carrierPayables } = payablesFor(s.placed!);
    expect(payables).toEqual([{ supplierId, currency: "CNY", amount: "185.00000000", amountUsd: "25.55283826" }]);
    expect(carrierPayables).toEqual([]);
    await domainKernel.commit(db, {
      streamType: "order",
      streamId: orderId,
      expectedVersion: s.version,
      type: "PaymentCaptured",
      public: { orderId, buyerRef: "byr_alice", provider: "stripe", amountUsd: "30.09", providerFeeUsd: "1.17", eligibleUsd: "24.40", payables } as never,
      actor: { kind: "provider", id: "stripe" },
    });
    expect(formatAmount(posted(await readBalance(db, acct.payable(supplierId, "CNY"))))).toBe("185.00000000");
    expect(formatAmount(posted(await readBalance(db, acct.profit)))).toBe("0.00000000");

    await rejects(orders.confirmDelivery(db, buyer, { orderId }), "INVALID_STATE");
    await orders.markShipped(db, boss, { orderId, supplierId, carrier: "YunExpress", trackingNumber: "YT123" });
    await orders.confirmDelivery(db, buyer, { orderId });
    const v = (await db.query<Record<string, any>>("SELECT * FROM orders_view WHERE id = $1", [orderId])).rows[0]!;
    expect(v.status).toBe("delivered");
    expect(v.shipments[0]).toMatchObject({ carrier: "YunExpress", trackingNumber: "YT123" });
    expect(formatAmount(posted(await readBalance(db, acct.available("byr_alice"))))).not.toBe("0.00000000");

    const snapshot = async () => JSON.stringify(await Promise.all(VIEWS.map(async (t) => (await db.query(`SELECT * FROM ${t} ORDER BY 1`)).rows)));
    const before = await snapshot();
    await domainKernel.rebuildViews(db);
    expect(await snapshot()).toBe(before);
    expect((await verifyLog(db)).problems).toEqual([]);
  });

  it("confirms delivery by itself 7 days after the latest arrival date, once", async () => {
    const { supplierId, boss, skuId } = await listed();
    const { orderId } = await orders.place(db, buyer, { items: [{ skuId, qty: 2 }], shipTo: address });
    const s = await getOrder(db, orderId);
    await domainKernel.commit(db, {
      streamType: "order",
      streamId: orderId,
      expectedVersion: s.version,
      type: "PaymentCaptured",
      public: { orderId, buyerRef: "byr_alice", provider: "stripe", amountUsd: "30.09", providerFeeUsd: "1.17", eligibleUsd: "24.40", payables: payablesFor(s.placed!).payables } as never,
      actor: { kind: "provider", id: "stripe" },
    });
    // 付款后、发货前：不会自动确认
    expect((await autoConfirmDeliveries(db, domainKernel, { now: new Date(Date.now() + 365 * 86_400_000) })).due).toEqual([]);
    await orders.markShipped(db, boss, { orderId, supplierId, carrier: "YunExpress", trackingNumber: "YT1" });
    const shippedAt = Date.parse((await db.query<{ shipments: { at: string }[] }>("SELECT shipments FROM orders_view WHERE id = $1", [orderId])).rows[0]!.shipments[0]!.at);
    // 线路最长 14 天（备货 2 + 运输 12），再加 7 天
    const dueAt = shippedAt + 21 * 86_400_000;
    expect((await autoConfirmDeliveries(db, domainKernel, { now: new Date(dueAt - 60_000) })).due).toEqual([]);
    const preview = await autoConfirmDeliveries(db, domainKernel, { now: new Date(dueAt), dryRun: true });
    expect(preview).toMatchObject({ due: [{ orderId, dueAt: new Date(dueAt).toISOString() }], confirmed: [] });
    expect((await getOrder(db, orderId)).status).toBe("shipped");
    const run = await autoConfirmDeliveries(db, domainKernel, { now: new Date(dueAt) });
    expect(run).toMatchObject({ confirmed: [orderId], failed: [] });
    expect((await getOrder(db, orderId)).status).toBe("delivered");
    expect(formatAmount(posted(await readBalance(db, acct.available("byr_alice"))))).not.toBe("0.00000000");
    const { rows } = await db.query<{ actor: { kind: string } }>("SELECT actor FROM events WHERE type = 'DeliveryConfirmed'");
    expect(rows.map((r) => (typeof r.actor === "string" ? JSON.parse(r.actor) : r.actor).kind)).toEqual(["system"]);
    // 再跑一次：没有可确认的
    expect(await autoConfirmDeliveries(db, domainKernel, { now: new Date(dueAt + 86_400_000) })).toMatchObject({ due: [], confirmed: [] });
    expect((await verifyLog(db)).problems).toEqual([]);
  });

  it("pays a supplier only for delivered orders, records the payment append-only, and keeps profit at zero", async () => {
    const { supplierId, boss, skuId } = await listed();
    const settle = settlementCommands(domainKernel);
    const paidOrder = async (qty: number, key: string) => {
      const { orderId } = await orders.place(db, buyer, { items: [{ skuId, qty }], shipTo: address });
      const s = await getOrder(db, orderId);
      await domainKernel.commit(db, {
        streamType: "order",
        streamId: orderId,
        expectedVersion: s.version,
        type: "PaymentCaptured",
        public: { orderId, buyerRef: "byr_alice", provider: "stripe", providerRef: key, amountUsd: s.placed!.totals.totalUsd, providerFeeUsd: "1.00", eligibleUsd: s.placed!.totals.itemsUsd, payables: payablesFor(s.placed!).payables } as never,
        actor: { kind: "provider", id: "stripe" },
      });
      return orderId;
    };
    const a = await paidOrder(2, "pi_a"); // 应付 145 + 运费 40 = 185 元
    const b = await paidOrder(1, "pi_b"); // 应付 72.50 + 运费 30 = 102.50 元
    const account = `CNY:supplier:${supplierId}:payable`;
    // 两单都没确认收货：全部压着，一分都不能付
    expect(await settleable(db, account)).toEqual({ owed: 28750000000n, held: 28750000000n, payable: 0n });
    await rejects(settle.record(db, admin, { supplierId, currency: "CNY", amount: "1.00", usdSpent: "0.14" }), "INVALID_STATE");
    // a 发货并确认收货：售后期（15 天）内仍压着；过了售后期 a 的 185 元可付，b 的仍压着
    await orders.markShipped(db, boss, { orderId: a, supplierId, carrier: "YunExpress", trackingNumber: "YT9" });
    await orders.confirmDelivery(db, buyer, { orderId: a });
    expect((await settleable(db, account)).payable).toBe(0n);
    await rejects(settle.record(db, admin, { supplierId, currency: "CNY", amount: "1.00", usdSpent: "0.14" }), "INVALID_STATE");
    const later = new Date(Date.now() + 16 * 86_400_000);
    expect((await settleable(db, account, later)).payable).toBe(18500000000n);
    await rejects(settle.record(db, admin, { supplierId, currency: "CNY", amount: "185.01", usdSpent: "25.60" }, { now: later }), "INVALID_STATE");
    await rejects(settle.record(db, boss, { supplierId, currency: "CNY", amount: "10", usdSpent: "1.40" }, { now: later }), "FORBIDDEN");
    await rejects(settle.record(db, admin, { supplierId, currency: "CNY", amount: "10" }, { now: later }), "INCOMPLETE");
    // 同时登记两笔 100：应付余额够付两笔，但可付的只有 185，只能成功一笔（可付金额在写入事务里、拿到锁之后才核对）
    const both = await Promise.allSettled([
      settle.record(db, admin, { supplierId, currency: "CNY", amount: "100", usdSpent: "13.90", provider: "bank", reference: "HSBC-0001", note: "first payout" }, { now: later }),
      settle.record(db, admin, { supplierId, currency: "CNY", amount: "100", usdSpent: "13.90", provider: "bank", reference: "HSBC-0002" }, { now: later }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((both.find((r) => r.status === "rejected") as PromiseRejectedResult).reason.code).toBe("INVALID_STATE");
    const { batchId } = (both.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ batchId: string }>).value;
    expect(await settleable(db, account, later)).toEqual({ owed: 18750000000n, held: 10250000000n, payable: 8500000000n });
    expect(formatAmount(posted(await readBalance(db, acct.profit)))).toBe("0.00000000");
    const list = await listSettlements(db);
    expect(list).toEqual([
      expect.objectContaining({ batchId, party: `supplier:${supplierId}`, currency: "CNY", amount: "100.00000000", usdSpent: "13.90000000", provider: "bank", by: "admin:adam" }),
    ]);
    // 流水号不进公开事件
    const { rows } = await db.query<{ public: unknown }>("SELECT public FROM events WHERE type = 'SettlementPaid'");
    expect(JSON.stringify(rows)).not.toMatch(/HSBC|first payout/);
    expect(list[0]!.reference).toMatch(/^HSBC-000[12]$/);
    expect((await verifyLog(db)).problems).toEqual([]);
    void b;
  });

  it("handles after-sales requests: one at a time, holds auto-confirm and payouts, closes by rejection or withdrawal", async () => {
    const { supplierId, boss, skuId } = await listed();
    const { orderId } = await orders.place(db, buyer, { items: [{ skuId, qty: 2 }], shipTo: address });
    const s0 = await getOrder(db, orderId);
    await domainKernel.commit(db, {
      streamType: "order",
      streamId: orderId,
      expectedVersion: s0.version,
      type: "PaymentCaptured",
      public: { orderId, buyerRef: "byr_alice", provider: "stripe", amountUsd: s0.placed!.totals.totalUsd, providerFeeUsd: "1.00", eligibleUsd: s0.placed!.totals.itemsUsd, payables: payablesFor(s0.placed!).payables } as never,
      actor: { kind: "provider", id: "stripe" },
    });
    const total = s0.placed!.totals.totalUsd;
    const ask = (over: Record<string, unknown> = {}) => orders.requestRefund(db, buyer, { orderId, reason: "damaged", amountUsd: "5.00", description: "cup arrived cracked", photos: ["a".repeat(64)], ...over } as never);

    // 只有买家本人能申请，AI 和商家都不行；金额不能超过实付
    const ai: Actor = { kind: "agent", id: "agt_1", onBehalfOf: "buyer:byr_alice", mandateId: "mdt_1" } as Actor;
    await rejects(orders.requestRefund(db, ai, { orderId, reason: "damaged", amountUsd: "5.00", description: "x" }), "FORBIDDEN");
    await rejects(orders.requestRefund(db, boss, { orderId, reason: "damaged", amountUsd: "5.00", description: "x" }), "FORBIDDEN");
    await rejects(ask({ amountUsd: formatAmount(parseAmount(total) + 1n) }), "INCOMPLETE");

    // 发货后申请：期间不自动确认收货，应付压着；同一时间只能有一个申请
    await orders.markShipped(db, boss, { orderId, supplierId, carrier: "YunExpress", trackingNumber: "YT7" });
    const { requestId } = await ask();
    await rejects(ask(), "INVALID_STATE");
    const farFuture = new Date(Date.now() + 365 * 86_400_000);
    expect((await autoConfirmDeliveries(db, domainKernel, { now: farFuture })).due).toEqual([]);
    expect((await settleable(db, `CNY:supplier:${supplierId}:payable`, farFuture)).payable).toBe(0n);
    const row = async () => (await db.query<{ after_sale: Record<string, unknown> }>("SELECT after_sale FROM orders_view WHERE id = $1", [orderId])).rows[0]!.after_sale;
    expect(await row()).toMatchObject({ requestId, status: "open", reason: "damaged", amountUsd: "5.00000000", photos: ["a".repeat(64)] });
    // 说明文字只进私密部分
    expect(JSON.stringify((await db.query("SELECT public FROM events WHERE type = 'RefundRequested'")).rows)).not.toMatch(/cracked/);

    // 商家表态；别的商家不行
    await rejects(orders.answerRefundRequest(db, { kind: "supplier", id: "sup_other" }, { orderId, requestId, supplierId: "sup_other", stance: "accept" }), "FORBIDDEN");
    await orders.answerRefundRequest(db, boss, { orderId, requestId, supplierId, stance: "dispute", note: "photo shows a different cup" });
    expect(await row()).toMatchObject({ answers: [expect.objectContaining({ supplierId, stance: "dispute" })] });

    // 平台驳回必须写理由；买家不能驳回，管理员不能替买家撤回
    await rejects(orders.closeRefundRequest(db, admin, { orderId, requestId, outcome: "rejected" }), "INCOMPLETE");
    await rejects(orders.closeRefundRequest(db, buyer, { orderId, requestId, outcome: "rejected", note: "no" }), "FORBIDDEN");
    await rejects(orders.closeRefundRequest(db, admin, { orderId, requestId, outcome: "withdrawn" }), "FORBIDDEN");
    await orders.closeRefundRequest(db, admin, { orderId, requestId, outcome: "rejected", note: "The photo shows a different item." });
    expect(await row()).toMatchObject({ status: "closed", outcome: "rejected" });
    expect((await autoConfirmDeliveries(db, domainKernel, { now: farFuture, dryRun: true })).due).toHaveLength(1);

    // 确认收货后售后期内还能申请，买家可以撤回；过了售后期不能再申请
    await orders.confirmDelivery(db, buyer, { orderId });
    const again = await ask({ reason: "missing_parts" });
    await orders.closeRefundRequest(db, buyer, { orderId, requestId: again.requestId, outcome: "withdrawn" });
    await rejects(orders.requestRefund(db, buyer, { orderId, reason: "other", amountUsd: "1.00", description: "late" }, { now: new Date(Date.now() + 16 * 86_400_000) }), "INVALID_STATE");
    expect((await verifyLog(db)).problems).toEqual([]);
  });

  it("lets a buyer's AI place an order but only the buyer confirm delivery", async () => {
    const { skuId } = await listed();
    const agent: Actor = { kind: "agent", id: "agt_shopper", mandateId: "mdt_1", onBehalfOf: "buyer:byr_alice" };
    const { orderId } = await orders.place(db, agent, { items: [{ skuId, qty: 1 }], shipTo: address });
    expect((await getOrder(db, orderId)).buyerRef).toBe("byr_alice");
    await rejects(orders.confirmDelivery(db, agent, { orderId }), "FORBIDDEN");
    await rejects(orders.place(db, { kind: "supplier", id: "x" }, { items: [{ skuId, qty: 1 }], shipTo: address }), "FORBIDDEN");
  });

  it("cancels only unpaid orders, and only for their buyer", async () => {
    const { skuId } = await listed();
    const { orderId } = await orders.place(db, buyer, { items: [{ skuId, qty: 1 }], shipTo: address });
    await rejects(orders.cancel(db, { kind: "buyer", id: "byr_bob" }, { orderId }), "FORBIDDEN");
    await orders.cancel(db, buyer, { orderId });
    await rejects(orders.cancel(db, buyer, { orderId }), "INVALID_STATE");
  });
});

describe("platform logistics (4PX) and product-page estimates", () => {
  // 模拟 4PX：两条线路，按重量计价
  const fourPx = async (req: { weightKg: string }) => {
    const kg = Number(req.weightKg);
    return [
      { route: "PX-ECONOMY", currency: "CNY" as const, cost: (25 + 40 * kg).toFixed(2) },
      { route: "PX-EXPRESS", currency: "CNY" as const, cost: (60 + 80 * kg).toFixed(2) },
    ];
  };

  it("shows a price range per destination on the product page", async () => {
    const { supplierId, boss, skuId } = await listed();
    await shipping.declare(db, boss, { supplierId, market: "TH", rule: { mode: "platform", carrier: "4px", handlingDays: 2 } });
    const { estimateShipping } = { estimateShipping: (await import("../src/index.js")).shippingEstimates };
    const e = await estimateShipping(db, fx, skuId, fourPx);
    expect(e.weightKg).toBe("0.42000000");
    // US：商家模板 30 元 → 4.27 美元；TH：4PX 两条线路 41.80 / 93.60 元
    expect(e.estimates).toEqual([
      { market: "US", minUsd: "4.27000000", maxUsd: "4.27000000", etaDays: { min: 9, max: 14 }, mode: "supplier", routes: 1, estimated: false },
      { market: "TH", minUsd: "5.95000000", maxUsd: "13.32000000", etaDays: { min: 7, max: 12 }, mode: "platform", routes: 2, estimated: false },
    ]);
    // 没配置平台物流时，该市场不显示，不影响其他市场
    expect((await estimateShipping(db, fx, skuId)).estimates.map((x) => x.market)).toEqual(["US"]);
  });

  it("charges the cheapest route at order time and owes the shipping to 4PX, not the supplier", async () => {
    const { supplierId, boss, skuId } = await listed();
    await shipping.declare(db, boss, { supplierId, market: "TH", rule: { mode: "platform", carrier: "4px", handlingDays: 2 } });
    const ordersTh = orderCommands(domainKernel, fx, fourPx);
    const { orderId } = await ordersTh.place(db, buyer, { items: [{ skuId, qty: 1 }], shipTo: { ...address, country: "TH", city: "Bangkok", postalCode: "10110" } });
    const s = await getOrder(db, orderId);
    expect(s.placed!.shipping[0]).toMatchObject({ payee: "carrier:4px", route: "PX-ECONOMY", cost: "41.80000000" });
    const { payables, carrierPayables } = payablesFor(s.placed!);
    expect(carrierPayables).toEqual([{ carrier: "4px", currency: "CNY", amount: "41.80000000", amountUsd: "5.77356021" }]);
    const { captureOrder } = await import("../src/index.js");
    await captureOrder(db, domainKernel, { orderId, provider: "stripe", amountUsd: s.placed!.totals.totalUsd, providerFeeUsd: "0.50", idempotencyKey: "pi_th" });
    expect(formatAmount(posted(await readBalance(db, acct.carrierPayable("4px", "CNY"))))).toBe("41.80000000");
    expect(formatAmount(posted(await readBalance(db, acct.payable(supplierId, "CNY"))))).toBe("72.50000000");
    expect(payables).toHaveLength(1);
    expect((await verifyLog(db)).problems).toEqual([]);
  });

  it("lets the buyer pick a faster route, charges that route, and refuses a route that is gone", async () => {
    const { supplierId, boss, skuId } = await listed();
    await shipping.declare(db, boss, { supplierId, market: "TH", rule: { mode: "platform", carrier: "4px", handlingDays: 2 } });
    const timed = async (req: { weightKg: string }) => [
      ...(await fourPx(req)).map((r) => ({ ...r, info: { estimated_time: r.route === "PX-EXPRESS" ? "3-5" : "8-20" } })),
      // 又贵又慢的线路不给买家选
      { route: "PX-SLOW", currency: "CNY" as const, cost: "99.00", info: { estimated_time: "15-30" } },
    ];
    const o = orderCommands(domainKernel, fx, timed);
    const q = await o.quote(db, { items: [{ skuId, qty: 1 }], market: "TH" });
    expect(q.shipping[0]!.route).toBe("PX-ECONOMY");
    expect(q.shippingOptions).toEqual([
      {
        supplierId,
        options: [
          { route: "PX-ECONOMY", tier: "economy", priceUsd: q.shipping[0]!.priceUsd, etaDays: { min: 10, max: 22 } },
          { route: "PX-EXPRESS", tier: "express", priceUsd: expect.any(String), etaDays: { min: 5, max: 7 } },
        ],
      },
    ]);
    const pick = [{ supplierId, route: "PX-EXPRESS" }];
    const fast = await o.quote(db, { items: [{ skuId, qty: 1 }], market: "TH", shipping: pick });
    expect(fast.shipping[0]).toMatchObject({ route: "PX-EXPRESS", cost: "93.60000000", etaDays: { min: 5, max: 7 } });
    expect(Number(fast.totals.totalUsd)).toBeGreaterThan(Number(q.totals.totalUsd));
    const th = { ...address, country: "TH" as const, city: "Bangkok", postalCode: "10110" };
    const { orderId, totals } = await o.place(db, buyer, { items: [{ skuId, qty: 1 }], shipTo: th, shipping: pick });
    expect(totals).toEqual(fast.totals);
    expect((await getOrder(db, orderId)).placed!.shipping[0]).toMatchObject({ route: "PX-EXPRESS", cost: "93.60000000" });
    // 报价时选的线路没了：报价退回最便宜的，下单直接拒绝（不悄悄换价）
    const gone = [{ supplierId, route: "PX-GONE" }];
    expect((await o.quote(db, { items: [{ skuId, qty: 1 }], market: "TH", shipping: gone })).shipping[0]!.route).toBe("PX-ECONOMY");
    await rejects(o.place(db, buyer, { items: [{ skuId, qty: 1 }], shipTo: th, shipping: gone }), "INCOMPLETE");
  });
});

