import type { Actor, Db } from "@maollar/core";
import { acct, posted, readBalance, verifyLog } from "@maollar/core";
import { domainKernel, productCommands, shippingCommands, supplierCommands } from "@maollar/domain";
import { formatAmount } from "@maollar/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { weeklySettlementDigest } from "../src/payments/weekly-settlement.js";
import { stripeClient } from "../src/integrations/stripe.js";
import { OPERATIONS } from "../src/operations/index.js";
import { testDb, testServices } from "./helpers.js";

/** 买家下单 → Stripe 付款 → 收款通知入账 → 发货 → 确认收货 → 退款（Stripe 用模拟接口） */
const WHSEC = "whsec_test";
let db: Db;
let app: ReturnType<typeof createApp>;
let stripeCalls: { url: string; body: string }[];
let paidCents = 3009;

/** Stripe 上每笔付款已退的金额（美分）；failRefunds 为 true 时退款请求失败 */
let refundsAt: Record<string, number[]>;
let failRefunds = false;
const stripeFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
  const u = String(url);
  stripeCalls.push({ url: u, body: String(init.body ?? "") });
  if (u.endsWith("/checkout/sessions")) return Response.json({ id: "cs_1", url: "https://checkout.stripe.com/c/pay/cs_1" });
  if (u.includes("/checkout/sessions?")) {
    const orderId = (globalThis as any).__orderId;
    return Response.json({ data: [{ client_reference_id: orderId, payment_status: "paid", payment_intent: (globalThis as any).__sessionPi ?? "pi_1" }] });
  }
  const pi = /\/payment_intents\/(pi_\w+)/.exec(u)?.[1];
  if (pi) {
    const orderId = (globalThis as any).__orderId;
    return Response.json({ id: pi, metadata: { orderId }, latest_charge: { id: `ch_${pi}`, balance_transaction: { amount: paidCents, fee: 117, currency: "usd", exchange_rate: null } } });
  }
  if (u.includes("/refunds?")) {
    const of = new URL(u).searchParams.get("payment_intent")!;
    return Response.json({ data: (refundsAt[of] ?? []).map((amount) => ({ amount, status: "succeeded" })), has_more: false });
  }
  if (u.endsWith("/refunds")) {
    if (failRefunds) return Response.json({ error: { message: "Stripe is down", code: "api_error" } }, { status: 500 });
    const f = new URLSearchParams(String(init.body ?? ""));
    const of = f.get("payment_intent")!;
    const amount = f.get("amount") ? Number(f.get("amount")) : paidCents;
    (refundsAt[of] ??= []).push(amount);
    return Response.json({ id: `re_${Object.values(refundsAt).flat().length}`, status: "succeeded", amount });
  }
  return Response.json({ error: { message: "unexpected" } }, { status: 400 });
}) as typeof fetch;

beforeEach(async () => {
  db = await testDb();
  stripeCalls = [];
  refundsAt = {};
  failRefunds = false;
  const stripe = stripeClient({ secretKey: "sk_test", webhookSecret: WHSEC, successUrl: "https://shop.test/o/{orderId}?paid=1", cancelUrl: "https://shop.test/o/{orderId}", fetch: stripeFetch });
  const services = testServices([], undefined, undefined, stripe);
  app = createApp({
    version: "test",
    operations: OPERATIONS,
    db: () => db,
    services: () => services,
    authenticate: async (req) => {
      const h = req.headers.get("x-test-actor");
      if (!h) return null;
      const actor = JSON.parse(h) as Actor;
      return { actor, scopes: actor.kind === "agent" ? ["orders.place", "orders.fulfil", "catalog.write"] : null, session: null };
    },
  });
});

async function call(actor: Actor | null, op: string, input: unknown, method: "GET" | "POST" = "POST", key: string = crypto.randomUUID()) {
  const headers: Record<string, string> = { "content-type": "application/json", "idempotency-key": key };
  if (actor) headers["x-test-actor"] = JSON.stringify(actor);
  const url = method === "GET" ? `/v1/${op}?${new URLSearchParams(input as Record<string, string>)}` : `/v1/${op}`;
  const res = await app.request(url, { method, headers, ...(method === "POST" ? { body: JSON.stringify(input) } : {}) });
  return { status: res.status, body: (await res.json()) as any };
}

async function webhook(event: unknown, secret = WHSEC) {
  const payload = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const res = await app.request("/webhooks/stripe", { method: "POST", headers: { "stripe-signature": `t=${t},v1=${sig}` }, body: payload });
  return { status: res.status, body: (await res.json()) as any };
}

const fx = async (c: string) => (c === "CNY" ? { usdRate: "0.13812345", source: "test", at: "2026-12-04T00:00:00.000Z" } : null);
const admin: Actor = { kind: "admin", id: "adam" };
const alice: Actor = { kind: "buyer", id: "byr_alice" };
const address = { name: "Alice", line1: "1 Main St", city: "Austin", postalCode: "78701", country: "US", email: "alice@example.com" };

async function listed() {
  const s = supplierCommands(domainKernel);
  const p = productCommands(domainKernel, fx);
  const { supplierId } = await s.invite(db, { kind: "partner", id: "p" }, { email: "boss@factory.test" });
  const boss: Actor = { kind: "supplier", id: supplierId };
  await s.join(db, boss, { supplierId });
  await s.updateProfile(db, boss, { supplierId, companyName: "示例", province: "浙江", city: "义乌", categories: [] });
  await s.addDocument(db, boss, { supplierId, docType: "business_license", sha256: "a".repeat(64), mime: "image/jpeg", bytes: 1, storageKey: "k" });
  await s.attest(db, boss, { supplierId, contentHash: (await s.attestationPreview(db, boss, supplierId)).contentHash });
  await s.review(db, admin, { supplierId, decision: "approve" });
  const { productId } = await p.draft(db, boss, { supplierId, title: { en: "Bottle" }, category: "home", description: { en: "Bottle" } });
  await p.addMedia(db, boss, { productId, sha256: "c".repeat(64), mime: "image/jpeg", bytes: 1, role: "image", storageKey: "k" });
  const { skuId } = await p.declareSku(db, boss, { productId, attributes: {}, facts: [{ key: "x:packageWeight", value: "0.42", unit: "KGM" }, { key: "schema:countryOfOrigin", value: "CN" }] });
  await p.recordCost(db, boss, { productId, skuId, currency: "CNY", amount: "72.50", moq: 1, leadTimeDays: 3 });
  await p.attest(db, boss, { productId, contentHash: (await p.attestationPreview(db, boss, productId)).contentHash });
  await p.review(db, admin, { productId, decision: "approve" });
  return { supplierId, boss, skuId };
}

describe("buying end to end", () => {
  it("quotes, orders, pays through Stripe, ships, delivers and refunds", async () => {
    const { supplierId, boss, skuId } = await listed();
    // 商家（或其 AI）设置运费
    const bot: Actor = { kind: "agent", id: "agt_s", mandateId: "m", onBehalfOf: `supplier:${supplierId}` };
    expect((await call(bot, "supplier.setShipping", { supplierId, market: "US", rule: { currency: "CNY", firstWeightKg: "0.5", firstPrice: "30", stepWeightKg: "0.5", stepPrice: "10", handlingDays: 2, transitDaysMin: 7, transitDaysMax: 12 } })).status).toBe(200);

    const quote = await call(null, "orders.quote", { items: JSON.stringify([{ skuId, qty: 2 }]), market: "US" }, "GET");
    expect(quote.body.totals).toEqual({ itemsUsd: "24.40000000", shippingUsd: "5.69000000", totalUsd: "30.09000000" });

    // 买家的 AI 下单
    const shopper: Actor = { kind: "agent", id: "agt_b", mandateId: "m2", onBehalfOf: "buyer:byr_alice" };
    const placed = await call(shopper, "orders.place", { items: [{ skuId, qty: 2 }], shipTo: address });
    expect(placed.status).toBe(200);
    const { orderId } = placed.body;
    (globalThis as any).__orderId = orderId;

    const checkout = await call(alice, "payments.checkout", { orderId });
    expect(checkout.body.url).toBe("https://checkout.stripe.com/c/pay/cs_1");
    const form = new URLSearchParams(stripeCalls[0]!.body);
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("1220");
    expect(form.get("line_items[0][quantity]")).toBe("2");
    expect(form.get("line_items[1][price_data][unit_amount]")).toBe("569");
    // 付款页显示商品名（不是规格编号）和运费天数
    expect(form.get("line_items[0][price_data][product_data][name]")).not.toMatch(/sku_/);
    expect(form.get("line_items[1][price_data][product_data][name]")).toBe("Shipping (9–14 days)");
    expect(form.get("metadata[orderId]")).toBe(orderId);
    expect(form.get("success_url")).toBe(`https://shop.test/o/${orderId}?paid=1`);

    // Stripe 通知：伪造签名被拒，真签名入账，重复通知不重复入账
    expect((await webhook({ id: "evt_x", type: "checkout.session.completed", data: { object: { payment_status: "paid", payment_intent: "pi_1" } } }, "whsec_wrong")).status).toBe(400);
    const paid = await webhook({ id: "evt_1", type: "checkout.session.completed", data: { object: { payment_status: "paid", payment_intent: "pi_1" } } });
    expect(paid.body).toMatchObject({ received: true, duplicate: false });
    const again = await webhook({ id: "evt_2", type: "payment_intent.succeeded", data: { object: { id: "pi_1" } } });
    expect(again.body).toMatchObject({ received: true, duplicate: true });
    expect((await db.query("SELECT * FROM events WHERE type = 'PaymentCaptured'")).rows).toHaveLength(1);
    expect(formatAmount(posted(await readBalance(db, acct.payable(supplierId, "CNY"))))).toBe("185.00000000");
    expect(formatAmount(posted(await readBalance(db, acct.profit)))).toBe("0.00000000");

    // 商家看到地址和自己的明细，看不到买家付了多少
    const asSupplier = await call(boss, "orders.get", { orderId }, "GET");
    expect(asSupplier.body).toMatchObject({ status: "paid", shipTo: { name: "Alice" }, totals: null, payment: null });
    expect((await call(boss, "orders.listForSupplier", { supplierId, status: "paid" }, "GET")).body.items).toHaveLength(1);
    expect((await call({ kind: "supplier", id: "sup_other" }, "orders.get", { orderId }, "GET")).status).toBe(404);

    await call(bot, "orders.markShipped", { orderId, supplierId, carrier: "YunExpress", trackingNumber: "YT1" });
    expect((await call(shopper, "orders.confirmDelivery", { orderId })).status).toBe(403);
    expect((await call(alice, "orders.confirmDelivery", { orderId })).status).toBe(200);
    expect((await call(alice, "orders.get", { orderId }, "GET")).body.status).toBe("delivered");

    // 商家责任：买家全额退款，Stripe 按美分退
    const refund = await call(admin, "orders.refund", { orderId, amountUsd: "30.09", liability: "supplier" }, "POST", "refund-1");
    expect(refund.body).toMatchObject({ toBuyerUsd: "30.09000000", providerRefund: { refundId: "re_1" } });
    const r = new URLSearchParams(stripeCalls.at(-1)!.body);
    expect(r.get("payment_intent")).toBe("pi_1");
    expect(r.get("amount")).toBe("3009");
    expect((await call(alice, "orders.get", { orderId }, "GET")).body.status).toBe("refunded");
    // 重试同一个退款：不重复记账，Stripe 用同一幂等键
    const retry = await call(admin, "orders.refund", { orderId, amountUsd: "30.09", liability: "supplier" }, "POST", "refund-1");
    expect(retry.body.seq).toBe(refund.body.seq);
    expect((await db.query("SELECT * FROM events WHERE type = 'PaymentRefunded'")).rows).toHaveLength(1);

    // 后台：总览、订单、应付款；非管理员看不到
    const ov = await call(admin, "admin.overview", {}, "GET");
    expect(ov.body).toMatchObject({ suppliers: { approved: 1 }, products: { approved: 1 }, orders: { refunded: 1 } });
    expect(ov.body.accounts.find((a: any) => a.account === "USD:platform:profit").posted).toBe("0.00000000");
    const orders = await call(admin, "admin.orders", {}, "GET");
    expect(orders.body.items[0]).toMatchObject({ orderId, status: "refunded", refundedUsd: "30.09000000", suppliers: 1 });
    const payables = await call(admin, "admin.payables", {}, "GET");
    expect(payables.body.items.find((x: any) => x.account === acct.payable(supplierId, "CNY"))).toMatchObject({ party: `supplier:${supplierId}` });
    expect((await call(admin, "admin.products", { status: "approved" }, "GET")).body.items).toHaveLength(1);
    expect((await call(alice, "admin.overview", {}, "GET")).status).toBe(403);

    expect((await verifyLog(db)).problems).toEqual([]);
  });

  it("refunds a second payment for an already-paid order in full, and reconciles refunds with Stripe", async () => {
    const { supplierId, skuId } = await listed();
    await shippingCommands(domainKernel).declare(db, { kind: "supplier", id: supplierId }, { supplierId, market: "US", rule: { currency: "CNY", firstWeightKg: "0.5", firstPrice: "30", stepWeightKg: "0.5", stepPrice: "10", handlingDays: 2, transitDaysMin: 7, transitDaysMax: 12 } });
    const { orderId } = (await call(alice, "orders.place", { items: [{ skuId, qty: 2 }], shipTo: address })).body;
    (globalThis as any).__orderId = orderId;
    await webhook({ id: "evt_1", type: "payment_intent.succeeded", data: { object: { id: "pi_1" } } });

    // 同一订单又付了一次（比如开了两个付款页）：不入账，整笔退回，后台有提醒
    const dup = await webhook({ id: "evt_2", type: "payment_intent.succeeded", data: { object: { id: "pi_2" } } });
    expect(dup.status).toBe(200);
    expect(refundsAt.pi_2).toEqual([paidCents]);
    expect(new URLSearchParams(stripeCalls.at(-1)!.body).get("amount")).toBeNull();
    expect((await db.query("SELECT * FROM events WHERE type = 'PaymentCaptured'")).rows).toHaveLength(1);
    const alerts = (await call(admin, "payments.failures", {}, "GET")).body.items;
    expect(alerts).toEqual([expect.objectContaining({ paymentRef: "pi_2", orderId, code: "AUTO_REFUNDED" })]);
    // 同一通知再来一次（Stripe 三天内会重发，幂等键 24 小时就失效）：不再发退款请求
    await webhook({ id: "evt_3", type: "payment_intent.succeeded", data: { object: { id: "pi_2" } } });
    expect(stripeCalls.filter((c) => c.url.endsWith("/refunds")).length).toBe(1);
    expect(refundsAt.pi_2).toEqual([paidCents]);
    expect((await call(admin, "payments.dismiss", { paymentRef: "pi_2" })).status).toBe(200);
    expect((await call(admin, "payments.failures", {}, "GET")).body.items).toEqual([]);
    // 看过并标掉之后再来一次通知：同样不会再退
    await webhook({ id: "evt_4", type: "payment_intent.succeeded", data: { object: { id: "pi_2" } } });
    expect(refundsAt.pi_2).toEqual([paidCents]);

    // 退款记了账但 Stripe 失败：对账任务补退差额，重跑不会多退
    failRefunds = true;
    const refund = await call(admin, "orders.refund", { orderId, amountUsd: "10.00", liability: "platform" });
    expect(refund.body.error.code).toBe("PROVIDER_REFUND_FAILED");
    failRefunds = false;
    expect((await call(admin, "payments.reconcileRefunds", { dryRun: true })).body.items).toEqual([expect.objectContaining({ orderId, ledgerCents: 1000, stripeCents: 0, action: "would_refund" })]);
    expect(refundsAt.pi_1).toBeUndefined();
    const fixed = await call(admin, "payments.reconcileRefunds", {});
    expect(fixed.body.items).toEqual([expect.objectContaining({ orderId, action: "refunded" })]);
    expect(refundsAt.pi_1).toEqual([1000]);
    expect((await call(admin, "payments.reconcileRefunds", {})).body.items).toEqual([]);
    expect(refundsAt.pi_1).toEqual([1000]);

    // Stripe 上退得比账本多（比如在 Stripe 后台手动退过）：只提醒，不自动处理，也不能直接标掉
    refundsAt.pi_1!.push(500);
    expect((await call(admin, "payments.reconcileRefunds", {})).body.items).toEqual([expect.objectContaining({ orderId, action: "over" })]);
    expect((await call(admin, "payments.failures", {}, "GET")).body.items).toEqual([expect.objectContaining({ paymentRef: `refund:${orderId}`, code: "REFUND_MISMATCH" })]);
    expect((await call(admin, "payments.dismiss", { paymentRef: `refund:${orderId}` })).body.error.code).toBe("INVALID_STATE");
    expect(refundsAt.pi_1).toEqual([1000, 500]);
    expect((await verifyLog(db)).problems).toEqual([]);
  });

  it("runs an after-sales request: buyer photos and request, factory view, refund closes it", async () => {
    const { supplierId, skuId } = await listed();
    await shippingCommands(domainKernel).declare(db, { kind: "supplier", id: supplierId }, { supplierId, market: "US", rule: { currency: "CNY", firstWeightKg: "0.5", firstPrice: "30", stepWeightKg: "0.5", stepPrice: "10", handlingDays: 2, transitDaysMin: 7, transitDaysMax: 12 } });
    const boss: Actor = { kind: "supplier", id: supplierId };
    const { orderId } = (await call(alice, "orders.place", { items: [{ skuId, qty: 2 }], shipTo: address })).body;
    (globalThis as any).__orderId = orderId;
    await webhook({ id: "evt_as", type: "payment_intent.succeeded", data: { object: { id: "pi_1" } } });

    // 买家上传照片（只能传图片）
    const photo = new TextEncoder().encode("\x89PNG fake cracked cup");
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", photo))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const put = (bytes: Uint8Array, h: string, type: string) =>
      app.request(`/v1/files/${h}`, { method: "PUT", headers: { "x-test-actor": JSON.stringify(alice), "content-type": type, "content-length": String(bytes.length) }, body: bytes as unknown as BodyInit });
    expect((await put(photo, hash, "image/png")).status).toBe(200);
    const pdf = new TextEncoder().encode("%PDF-1.4");
    const pdfHash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", pdf))].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect((await put(pdf, pdfHash, "application/pdf")).status).toBe(415);

    // 别人的照片不能附；自己的可以
    expect((await call(alice, "orders.requestRefund", { orderId, reason: "damaged", amountUsd: "5.00", description: "cup arrived cracked", photos: ["d".repeat(64)] })).body.error.code).toBe("INVALID_INPUT");
    const req = await call(alice, "orders.requestRefund", { orderId, reason: "damaged", amountUsd: "5.00", description: "cup arrived cracked", photos: [hash] });
    expect(req.status).toBe(200);
    const requestId = req.body.requestId as string;

    // 商家看得到申请、说明和照片，能表态
    const seen = (await call(boss, "orders.get", { orderId }, "GET")).body;
    expect(seen.afterSale).toMatchObject({ requestId, status: "open", reason: "damaged", amountUsd: "5.00000000", description: "cup arrived cracked", photos: [hash] });
    const img = await app.request(`/v1/files/${hash}`, { headers: { "x-test-actor": JSON.stringify(boss) } });
    expect(img.status).toBe(200);
    // 不相关的商家看不到这张照片
    expect((await app.request(`/v1/files/${hash}`, { headers: { "x-test-actor": JSON.stringify({ kind: "supplier", id: "sup_other" }) } })).status).toBe(404);
    expect((await call(boss, "orders.answerRefundRequest", { orderId, requestId, supplierId, stance: "accept", note: "sorry, we will pack better" })).status).toBe(200);
    expect((await call(alice, "orders.get", { orderId }, "GET")).body.afterSale.answers).toEqual([expect.objectContaining({ stance: "accept", note: "sorry, we will pack better" })]);

    // 管理员按申请退款：退款后申请自动结束
    const refund = await call(admin, "orders.refund", { orderId, amountUsd: "5.00", liability: "supplier", supplierId, reason: "Damaged in transit, factory agreed" });
    expect(refund.status).toBe(200);
    const after = (await call(alice, "orders.get", { orderId }, "GET")).body.afterSale;
    expect(after).toMatchObject({ status: "closed", outcome: "refunded", note: "Damaged in transit, factory agreed" });
    expect(refundsAt.pi_1).toEqual([500]);

    // 连点：10 分钟内同样金额、同样责任方的退款被拦下，明确确认才再退（2026-12-26 预览环境退了 4 次）
    const again = await call(admin, "orders.refund", { orderId, amountUsd: "5.00", liability: "supplier", supplierId, reason: "Damaged in transit, factory agreed" });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("DUPLICATE_REFUND");
    expect(refundsAt.pi_1).toEqual([500]);
    expect((await call(admin, "orders.refund", { orderId, amountUsd: "5.00", liability: "supplier", supplierId, confirmRepeat: true })).status).toBe(200);
    expect(refundsAt.pi_1).toEqual([500, 500]);

    // 可以再申请一次，平台驳回要写理由，买家能看到
    const second = (await call(alice, "orders.requestRefund", { orderId, reason: "other", amountUsd: "1.00", description: "lid is loose" })).body.requestId as string;
    expect((await call(admin, "orders.rejectRefundRequest", { orderId, requestId: second, note: "" })).status).toBe(400);
    expect((await call(admin, "orders.rejectRefundRequest", { orderId, requestId: second, note: "The lid is designed to twist off." })).status).toBe(200);
    expect((await call(alice, "orders.get", { orderId }, "GET")).body.afterSale).toMatchObject({ requestId: second, outcome: "rejected", note: "The lid is designed to twist off." });
    expect((await verifyLog(db)).problems).toEqual([]);
  });

  it("lists what can be paid this week only after the 15-day after-sales period", async () => {
    const { supplierId, skuId } = await listed();
    await shippingCommands(domainKernel).declare(db, { kind: "supplier", id: supplierId }, { supplierId, market: "US", rule: { currency: "CNY", firstWeightKg: "0.5", firstPrice: "30", stepWeightKg: "0.5", stepPrice: "10", handlingDays: 2, transitDaysMin: 7, transitDaysMax: 12 } });
    const boss: Actor = { kind: "supplier", id: supplierId };
    const { orderId } = (await call(alice, "orders.place", { items: [{ skuId, qty: 2 }], shipTo: address })).body;
    (globalThis as any).__orderId = orderId;
    await webhook({ id: "evt_wk", type: "payment_intent.succeeded", data: { object: { id: "pi_1" } } });
    await call(boss, "orders.markShipped", { orderId, supplierId, carrier: "YunExpress", trackingNumber: "YT1" });
    await call(alice, "orders.confirmDelivery", { orderId });
    const sent: { subject: string; text: string }[] = [];
    const notify = async (subject: string, text: string) => void sent.push({ subject, text });
    // 刚确认收货：还在售后期，本周没有可结算的
    expect(await weeklySettlementDigest(db, notify)).toEqual({ parties: 0 });
    expect(sent).toEqual([]);
    // 过了 15 天：商家的人民币应付出现在清单里
    expect(await weeklySettlementDigest(db, notify, new Date(Date.now() + 16 * 86_400_000))).toEqual({ parties: 1 });
    expect(sent[0]!.subject).toMatch(/本周可结算 1 笔/);
    expect(sent[0]!.text).toMatch(/CNY 185\.00000000/);
  });

  it("refunds a payment that arrives after the buyer cancelled, and keeps the order cancelled", async () => {
    const { supplierId, skuId } = await listed();
    await shippingCommands(domainKernel).declare(db, { kind: "supplier", id: supplierId }, { supplierId, market: "US", rule: { currency: "CNY", firstWeightKg: "0.5", firstPrice: "30", stepWeightKg: "0.5", stepPrice: "10", handlingDays: 2, transitDaysMin: 7, transitDaysMax: 12 } });
    const { orderId } = (await call(alice, "orders.place", { items: [{ skuId, qty: 2 }], shipTo: address })).body;
    (globalThis as any).__orderId = orderId;
    expect((await call(alice, "orders.cancel", { orderId })).status).toBe(200);
    // 买家取消时付款页还开着，之后付了款
    const late = await webhook({ id: "evt_late", type: "payment_intent.succeeded", data: { object: { id: "pi_1" } } });
    expect(late.status).toBe(200);
    expect(refundsAt.pi_1).toEqual([paidCents]);
    expect((await call(alice, "orders.get", { orderId }, "GET")).body.status).toBe("cancelled");
    expect((await db.query("SELECT * FROM events WHERE type = 'PaymentCaptured'")).rows).toHaveLength(0);
    expect(formatAmount(posted(await readBalance(db, acct.payable(supplierId, "CNY"))))).toBe("0.00000000");
    const alerts = (await call(admin, "payments.failures", {}, "GET")).body.items;
    expect(alerts).toEqual([expect.objectContaining({ paymentRef: "pi_1", code: "AUTO_REFUNDED", message: expect.stringMatching(/cancelled/) })]);
    // 后台"向 Stripe 核对付款"也不会把它记成已付款，也不会再退一次
    expect((await call(admin, "payments.reconcile", { orderId })).body).toMatchObject({ found: true, recorded: false, paymentRef: "pi_1", code: "AUTO_REFUNDED" });
    expect((await call(alice, "orders.get", { orderId }, "GET")).body.status).toBe("cancelled");
    expect(refundsAt.pi_1).toEqual([paidCents]);

    // 另一笔：取消后付了款、但付款通知丢了。后台核对能找出来并退回
    const second = (await call(alice, "orders.place", { items: [{ skuId, qty: 1 }], shipTo: address })).body.orderId as string;
    (globalThis as any).__orderId = second;
    (globalThis as any).__sessionPi = "pi_3";
    await call(alice, "orders.cancel", { orderId: second });
    expect((await call(admin, "payments.reconcile", { orderId: second })).body).toMatchObject({ found: true, recorded: false, paymentRef: "pi_3", code: "AUTO_REFUNDED" });
    expect(refundsAt.pi_3).toEqual([paidCents]);
    expect((await call(alice, "orders.get", { orderId: second }, "GET")).body.status).toBe("cancelled");
    delete (globalThis as any).__sessionPi;
    expect((await verifyLog(db)).problems).toEqual([]);
  });

  it("refuses orders to destinations the supplier does not ship to, and checkout before configuration", async () => {
    const { skuId } = await listed();
    const r = await call(alice, "orders.place", { items: [{ skuId, qty: 1 }], shipTo: { ...address, country: "TH" } });
    expect(r.body.error.code).toBe("INCOMPLETE");
    const bare = createApp({ version: "t", operations: OPERATIONS, db: () => db, services: () => testServices() });
    const res = await bare.request("/webhooks/stripe", { method: "POST", body: "{}" });
    expect(res.status).toBe(503);
  });

  it("refunds a buyer-fault return to the cent and keeps the sub-cent remainder in the budget", async () => {
    const { supplierId, skuId } = await listed();
    await shippingCommands(domainKernel).declare(db, { kind: "supplier", id: supplierId }, { supplierId, market: "US", rule: { currency: "CNY", firstWeightKg: "0.5", firstPrice: "30", stepWeightKg: "0.5", stepPrice: "10", handlingDays: 2, transitDaysMin: 7, transitDaysMax: 12 } });
    const { orderId } = (await call(alice, "orders.place", { items: [{ skuId, qty: 2 }], shipTo: address })).body;
    (globalThis as any).__orderId = orderId;
    await webhook({ id: "evt_1", type: "payment_intent.succeeded", data: { object: { id: "pi_1" } } });
    const r = await call(admin, "orders.refund", { orderId, amountUsd: "30.09", liability: "buyer" });
    expect(r.body.toBuyerUsd).toMatch(/^\d+\.\d{2}000000$/);
    expect(new URLSearchParams(stripeCalls.at(-1)!.body).get("amount")).toBe(String(Math.round(Number(r.body.toBuyerUsd) * 100)));
    expect((await verifyLog(db)).problems).toEqual([]);
  });
});
