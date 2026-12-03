import { PGlite } from "@electric-sql/pglite";
import { acct, posted, readBalance, verifyLog, type Actor, type Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { formatAmount } from "@maollar/shared";
import { beforeEach, describe, expect, it } from "vitest";
import {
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
  const pg = new PGlite();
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
    const payables = payablesFor(s.placed!);
    expect(payables).toEqual([{ supplierId, currency: "CNY", amount: "185.00000000", amountUsd: "25.55283826" }]);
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
