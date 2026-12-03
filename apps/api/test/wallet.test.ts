import type { Actor, Db } from "@maollar/core";
import { acct, posted, readBalance, verifyLog } from "@maollar/core";
import { domainKernel, mandateCommands, productCommands, shippingCommands, supplierCommands } from "@maollar/domain";
import { formatAmount } from "@maollar/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { stripeClient } from "../src/integrations/stripe.js";
import { OPERATIONS } from "../src/operations/index.js";
import { testDb, testServices } from "./helpers.js";

/** 预付余额：充值 → AI 用余额付款 → 退款回余额；功能关闭时全部拒绝 */
const WHSEC = "whsec_w";
let db: Db;
let pi: { metadata: Record<string, string>; amount: number; fee: number };
const stripeFetch = (async (url: string | URL | Request) => {
  const u = String(url);
  if (u.endsWith("/checkout/sessions")) return Response.json({ id: "cs_t", url: "https://checkout.stripe.com/c/pay/cs_t" });
  if (u.includes("/payment_intents/")) return Response.json({ id: "pi_t", metadata: pi.metadata, latest_charge: { id: "ch", balance_transaction: { amount: pi.amount, fee: pi.fee, currency: "usd", exchange_rate: null } } });
  return Response.json({}, { status: 400 });
}) as typeof fetch;

const outbox: { to: string; subject: string; text: string }[] = [];
function makeApp(wallet: boolean) {
  const stripe = stripeClient({ secretKey: "sk", webhookSecret: WHSEC, successUrl: "https://s/{orderId}", cancelUrl: "https://c/{orderId}", fetch: stripeFetch });
  const services = testServices(outbox, undefined, undefined, stripe, { wallet });
  return createApp({
    version: "t",
    operations: OPERATIONS,
    db: () => db,
    services: () => services,
    authenticate: async (req) => {
      const h = req.headers.get("x-test-actor");
      if (!h) return null;
      const actor = JSON.parse(h) as Actor;
      return { actor, scopes: actor.kind === "agent" ? ["orders.place", "wallet.pay"] : null, session: null };
    },
  });
}
let app = makeApp(true);

beforeEach(async () => {
  db = await testDb();
  app = makeApp(true);
});

async function call(actor: Actor | null, op: string, input: unknown, method: "GET" | "POST" = "POST") {
  const headers: Record<string, string> = { "content-type": "application/json", "idempotency-key": crypto.randomUUID() };
  if (actor) headers["x-test-actor"] = JSON.stringify(actor);
  const url = method === "GET" ? `/v1/${op}` : `/v1/${op}`;
  const res = await app.request(url, { method, headers, ...(method === "POST" ? { body: JSON.stringify(input) } : {}) });
  return { status: res.status, body: (await res.json()) as any };
}

async function webhook(event: unknown) {
  const payload = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(WHSEC), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return (await app.request("/webhooks/stripe", { method: "POST", headers: { "stripe-signature": `t=${t},v1=${sig}` }, body: payload })).json() as Promise<any>;
}

const fx = async (c: string) => (c === "CNY" ? { usdRate: "0.13812345", source: "t", at: "2026-12-04T00:00:00.000Z" } : null);
const alice: Actor = { kind: "buyer", id: "byr_alice" };
const shopper: Actor = { kind: "agent", id: "agt", mandateId: "m", onBehalfOf: "buyer:byr_alice" };

async function listedSku() {
  const admin: Actor = { kind: "admin", id: "a" };
  const s = supplierCommands(domainKernel);
  const p = productCommands(domainKernel, fx);
  const { supplierId } = await s.invite(db, { kind: "partner", id: "p" }, { email: "b@f.test" });
  const boss: Actor = { kind: "supplier", id: supplierId };
  await s.join(db, boss, { supplierId });
  await s.updateProfile(db, boss, { supplierId, companyName: "示例", province: "浙江", city: "义乌", categories: [] });
  await s.addDocument(db, boss, { supplierId, docType: "business_license", sha256: "a".repeat(64), mime: "image/jpeg", bytes: 1, storageKey: "k" });
  await s.attest(db, boss, { supplierId, contentHash: (await s.attestationPreview(db, boss, supplierId)).contentHash });
  await s.review(db, admin, { supplierId, decision: "approve" });
  await shippingCommands(domainKernel).declare(db, boss, { supplierId, market: "US", rule: { currency: "CNY", firstWeightKg: "0.5", firstPrice: "30", stepWeightKg: "0.5", stepPrice: "10", handlingDays: 2, transitDaysMin: 7, transitDaysMax: 12 } });
  const { productId } = await p.draft(db, boss, { supplierId, title: { en: "Bottle" }, category: "home", description: { en: "Bottle" } });
  await p.addMedia(db, boss, { productId, sha256: "c".repeat(64), mime: "image/jpeg", bytes: 1, role: "image", storageKey: "k" });
  const { skuId } = await p.declareSku(db, boss, { productId, attributes: {}, facts: [{ key: "x:packageWeight", value: "0.42", unit: "KGM" }, { key: "schema:countryOfOrigin", value: "CN" }] });
  await p.recordCost(db, boss, { productId, skuId, currency: "CNY", amount: "72.50", moq: 1, leadTimeDays: 3 });
  await p.attest(db, boss, { productId, contentHash: (await p.attestationPreview(db, boss, productId)).contentHash });
  await p.review(db, admin, { productId, decision: "approve" });
  return skuId;
}

const address = { name: "Alice", line1: "1 Main St", city: "Austin", country: "US" };

describe("prepaid balance", () => {
  it("tops up through Stripe, lets the buyer's AI pay from it, and refunds back into it", async () => {
    const skuId = await listedSku();
    expect((await call(alice, "wallet.topUp", { amountUsd: "50" })).body.url).toContain("checkout.stripe.com");
    pi = { metadata: { kind: "topup", buyerRef: "byr_alice", orderId: "top_x" }, amount: 5000, fee: 175 };
    expect(await webhook({ id: "e1", type: "payment_intent.succeeded", data: { object: { id: "pi_t" } } })).toMatchObject({ received: true, duplicate: false });
    expect(await webhook({ id: "e2", type: "payment_intent.succeeded", data: { object: { id: "pi_t" } } })).toMatchObject({ duplicate: true });
    expect((await call(shopper, "wallet.get", {}, "GET")).body.balanceUsd).toBe("50.00000000");

    // AI 下单并直接用余额付款，不需要付款页
    const { orderId } = (await call(shopper, "orders.place", { items: [{ skuId, qty: 1 }], shipTo: address })).body;
    const paid = await call(shopper, "payments.payWithWallet", { orderId });
    expect(paid.status).toBe(200);
    expect((await call(alice, "wallet.get", {}, "GET")).body.balanceUsd).toBe("33.53000000"); // 50 − (12.20 + 4.27 运费)
    expect(formatAmount(posted(await readBalance(db, acct.profit)))).toBe("0.00000000");

    // 余额不够的订单整笔拒绝
    const { orderId: big } = (await call(shopper, "orders.place", { items: [{ skuId, qty: 3 }], shipTo: address })).body;
    expect((await call(shopper, "payments.payWithWallet", { orderId: big })).body.error.code).toBe("INSUFFICIENT_BALANCE");

    // 平台责任全额退款 → 退回余额
    const r = await call({ kind: "admin", id: "a" }, "orders.refund", { orderId, amountUsd: "16.47", liability: "platform" });
    expect(r.body.providerRefund).toBeNull();
    expect((await call(alice, "wallet.get", {}, "GET")).body.balanceUsd).toBe("50.00000000");
    expect((await verifyLog(db)).problems).toEqual([]);
  });

  it("stays closed until the owner turns it on", async () => {
    app = makeApp(false);
    expect((await call(alice, "wallet.get", {}, "GET")).body.error.code).toBe("FEATURE_DISABLED");
    expect((await call(alice, "wallet.topUp", { amountUsd: "50" })).body.error.code).toBe("FEATURE_DISABLED");
  });
});

describe("AI spending limits", () => {
  it("keeps the agent within the buyer's per-order and total limits and e-mails the buyer at once", async () => {
    const skuId = await listedSku();
    await db.query("INSERT INTO accounts (id, email, kind, principal_id, updated_seq) VALUES ('buyer:byr_alice', 'alice@buyer.test', 'buyer', 'byr_alice', 0)");
    const agentKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const m = await mandateCommands(domainKernel).issue(db, alice, {
      agentName: "Alice's shopping AI",
      agentKey,
      scopes: ["orders.place"],
      expiresInDays: 30,
      limits: { perOrderUsd: "20", totalUsd: "40" },
    });
    const ai: Actor = { kind: "agent", id: m.agentId, mandateId: m.mandateId, onBehalfOf: "buyer:byr_alice" };

    // 单笔 16.47 在 20 以内
    const first = await call(ai, "orders.place", { items: [{ skuId, qty: 1 }], shipTo: address });
    expect(first.status).toBe(200);
    const mail = outbox.at(-1)!;
    expect(mail.to).toBe("alice@buyer.test");
    expect(mail.subject).toContain("Alice's shopping AI placed an order for you: $16.47");
    expect(mail.text).toContain(`/orders/${first.body.orderId}`);
    expect(mail.text).toContain("Nothing has been charged");

    // 单笔超过 20
    const big = await call(ai, "orders.place", { items: [{ skuId, qty: 2 }], shipTo: address });
    expect(big.body.error).toMatchObject({ code: "MANDATE_LIMIT", detail: { limit: "perOrderUsd" } });

    // 第二笔后累计 32.94，第三笔会超过 40
    expect((await call(ai, "orders.place", { items: [{ skuId, qty: 1 }], shipTo: address })).status).toBe(200);
    const third = await call(ai, "orders.place", { items: [{ skuId, qty: 1 }], shipTo: address });
    expect(third.body.error).toMatchObject({ code: "MANDATE_LIMIT", detail: { limit: "totalUsd", spentUsd: "32.94000000" } });

    // 取消的订单不计入
    expect((await call(alice, "orders.cancel", { orderId: first.body.orderId })).status).toBe(200);
    expect((await call(ai, "orders.place", { items: [{ skuId, qty: 1 }], shipTo: address })).status).toBe(200);

    // 买家本人下单不受限制，也不发提醒
    const before = outbox.length;
    expect((await call(alice, "orders.place", { items: [{ skuId, qty: 3 }], shipTo: address })).status).toBe(200);
    expect(outbox.length).toBe(before);

    const list = (await call(alice, "mandate.list", {}, "GET")).body.items;
    expect(list[0]).toMatchObject({ limits: { perOrderUsd: "20", totalUsd: "40" }, spentUsd: "32.94000000" });
  });
});
