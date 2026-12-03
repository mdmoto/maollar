import type { Actor, Db } from "@maollar/core";
import { domainKernel } from "@maollar/domain";
import { base58Encode, siwsMessage, toBase64 } from "@maollar/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { base32Decode, totpAt } from "../src/auth/security.js";
import { OPERATIONS } from "../src/operations/index.js";
import { testDb, testServices, type Outbox } from "./helpers.js";

/** 兑换（docs/06 §13）：入口票据 → 验证器 → 绑定地址 → 双重验证兑换；冻结；AI 不能兑换 */
let db: Db;
let outbox: Outbox;
const BUYER = "byr_ex";
const EMAIL = "ex@buyer.test";

function makeApp() {
  const services = testServices(outbox);
  return createApp({
    version: "t",
    operations: OPERATIONS,
    db: () => db,
    services: () => services,
    authenticate: async (req) => {
      const h = req.headers.get("x-test-actor");
      if (!h) return null;
      const actor = JSON.parse(h) as Actor;
      if (actor.kind === "agent") return { actor, scopes: ["orders.place", "wallet.pay"], session: null };
      return { actor, scopes: null, session: { tokenHash: "t", email: actor.kind === "buyer" ? EMAIL : null, accountId: `${actor.kind}:${actor.id}` } };
    },
  });
}
let app = makeApp();
const me: Actor = { kind: "buyer", id: BUYER };
const admin: Actor = { kind: "admin", id: "adam" };

async function call(actor: Actor | null, op: string, input: unknown = {}, method: "GET" | "POST" = "POST") {
  const headers: Record<string, string> = { "content-type": "application/json", "idempotency-key": crypto.randomUUID() };
  if (actor) headers["x-test-actor"] = JSON.stringify(actor);
  const url = method === "GET" ? `/v1/${op}?${new URLSearchParams(input as Record<string, string>)}` : `/v1/${op}`;
  const res = await app.request(url, { method, headers, ...(method === "POST" ? { body: JSON.stringify(input) } : {}) });
  return { status: res.status, body: (await res.json()) as any };
}

const lastCode = () => /code is (\d{6})/.exec(outbox.at(-1)!.text)![1]!;
let clock = Date.parse("2026-12-03T12:00:00Z");
const tick = (s = 31) => vi.setSystemTime((clock += s * 1000));
let totpSecret = "";
const totp = async () => totpAt(base32Decode(totpSecret), Math.floor(Date.now() / 30000));

async function earn(orderId: string, usd: string) {
  const sys: Actor = { kind: "provider", id: "stripe" };
  const pub = { orderId, buyerRef: BUYER, provider: "stripe", amountUsd: usd, providerFeeUsd: "0", eligibleUsd: usd, payables: [{ supplierId: "s1", amountUsd: "1.00" }] };
  await domainKernel.commit(db, { streamType: "test-order", streamId: orderId, expectedVersion: 0, type: "PaymentCaptured", public: pub, actor: sys });
  await domainKernel.commit(db, { streamType: "test-order", streamId: orderId, expectedVersion: 1, type: "DeliveryConfirmed", public: { orderId }, actor: sys });
}

async function wallet() {
  const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const address = base58Encode(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)));
  return {
    address,
    async prove(entry: string, origin = "http://localhost:5173") {
      const c = await call(me, "exchange.walletChallenge", { entry, address, origin });
      expect(c.status).toBe(200);
      const msg = new TextEncoder().encode(siwsMessage(c.body));
      const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, msg));
      return { signedMessage: toBase64(msg), signature: toBase64(sig) };
    },
  };
}

const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");

/** 在数据库里登记一把 Ed25519 通行密钥，并能像真的设备一样签名（WebAuthn 断言） */
async function addPasskey() {
  const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const x = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  const cose = new Uint8Array([0xa4, 0x01, 0x01, 0x03, 0x27, 0x20, 0x06, 0x21, 0x58, 0x20, ...x]);
  const id = b64u(crypto.getRandomValues(new Uint8Array(16)));
  await db.query("INSERT INTO passkeys (credential_id, email, public_key, counter, transports, created_at) VALUES ($1, $2, $3, 0, '[]'::jsonb, now())", [id, EMAIL, b64u(cose)]);
  return {
    async sign(challenge: string) {
      const clientData = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge, origin: "http://localhost:5173", crossOrigin: false }));
      const rpHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("localhost")));
      const authData = new Uint8Array([...rpHash, 0x05, 0, 0, 0, 1]);
      const cdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientData));
      const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, new Uint8Array([...authData, ...cdHash])));
      return { id, rawId: id, type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(sig) } };
    },
  };
}

async function enter() {
  const t = await call(me, "exchange.ticket");
  const e = await call(me, "exchange.enter", { ticket: t.body.ticket });
  expect(e.status).toBe(200);
  // 票据只能用一次
  expect((await call(me, "exchange.enter", { ticket: t.body.ticket })).body.error.code).toBe("ENTRY_REQUIRED");
  return e.body.entry as string;
}

async function enableTotp() {
  const s = await call(me, "security.totpSetup");
  totpSecret = s.body.secret;
  expect(s.body.otpauthUri).toContain("otpauth://totp/MaoMall");
  await call(me, "security.sendCode", { action: "totp.enable" });
  const r = await call(me, "security.totpEnable", { totpCode: await totp(), emailCode: lastCode() });
  expect(r.body).toEqual({ enabled: true });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clock = Date.parse("2026-12-03T12:00:00Z");
  vi.setSystemTime(clock);
  db = await testDb();
  outbox = [];
  app = makeApp();
  await earn("o1", "20");
});
afterEach(() => vi.useRealTimers());

describe("exchange", () => {
  it("runs the whole flow with an entry ticket, authenticator, e-mail code and a locked address", async () => {
    expect((await call(me, "exchange.status", { entry: "x".repeat(30) }, "GET")).body.error.code).toBe("ENTRY_REQUIRED");
    const entry = await enter();
    let st = await call(me, "exchange.status", { entry }, "GET");
    expect(st.body.payout).toBeNull();
    expect(Number(st.body.balance.available)).toBeGreaterThan(19000);

    // 未开通验证器不能绑定
    const w = await wallet();
    tick();
    await call(me, "security.sendCode", { action: "address.bind", entry, address: w.address });
    const early = await call(me, "exchange.bindAddress", { entry, address: w.address, wallet: "Test", ...(await w.prove(entry)), totpCode: "000000", emailCode: lastCode() });
    expect(early.body.error.code).toBe("TOTP_NOT_ENABLED");

    tick();
    await enableTotp();
    // 防钓鱼码：之后所有邮件都带上
    tick();
    await call(me, "security.sendCode", { action: "antiPhishing.set", code: "blue whale 7" });
    tick();
    expect((await call(me, "security.setAntiPhishing", { code: "blue whale 7", totpCode: await totp(), emailCode: lastCode() })).body).toEqual({ antiPhishing: "blue whale 7" });

    // 绑定：钱包签文字 + 双重验证
    tick();
    await call(me, "security.sendCode", { action: "address.bind", entry, address: w.address });
    expect(outbox.at(-1)!.text).toMatch(/^Anti-phishing code \/ 防钓鱼码: blue whale 7/);
    expect(outbox.at(-1)!.text).toContain(`…${w.address.slice(-4)}`);
    const bindCode = lastCode();
    const proof = await w.prove(entry);
    // 发往别的网站的签名不认
    const evil = await w.prove(entry);
    const evilText = atob(evil.signedMessage).replace("localhost:5173", "evil.example");
    const forged = await call(me, "exchange.bindAddress", { entry, address: w.address, wallet: "Test", signedMessage: btoa(evilText), signature: evil.signature, totpCode: await totp(), emailCode: bindCode });
    expect(forged.body.error.code).toBe("INVALID_WALLET_PROOF");
    const bound = await call(me, "exchange.bindAddress", { entry, address: w.address, wallet: "Test", ...proof, totpCode: await totp(), emailCode: bindCode });
    expect(bound.body).toEqual({ address: w.address });
    expect(outbox.at(-1)!.subject).toContain("security notice");

    // 兑换：邮件写明数量和地址尾号；验证码只对这一笔有效
    tick();
    await call(me, "security.sendCode", { action: "exchange", entry, amount: "100" });
    expect(outbox.at(-1)!.text).toContain("Exchange 100 Maocoin");
    const exCode = lastCode();
    const wrongAmount = await call(me, "exchange.request", { entry, amount: "200", totpCode: await totp(), emailCode: exCode });
    expect(wrongAmount.body.error.code).toBe("INVALID_EMAIL_CODE");
    tick();
    const r = await call(me, "exchange.request", { entry, amount: "100", totpCode: await totp(), emailCode: exCode });
    expect(r.status).toBe(200);
    expect(r.body.address).toBe(w.address);
    // 同一个验证器码不能用两次
    await call(me, "security.sendCode", { action: "exchange", entry, amount: "50" }).catch(() => null);
    const reuse = await call(me, "exchange.request", { entry, amount: "50", totpCode: await totp(), emailCode: lastCode() });
    expect(reuse.body.error.code).toBe("INVALID_TOTP");

    st = await call(me, "exchange.status", { entry }, "GET");
    expect(st.body.balance.exchanging).toBe("100.00000000");
    expect(st.body.exchanges[0].status).toBe("requested");

    // 公开记录：没有买家编号，地址只显示首尾
    const pub = await call(null, "exchange.public", {}, "GET");
    expect(pub.body.exchanges[0].amount).toBe("100.00000000");
    expect(JSON.stringify(pub.body)).not.toContain(BUYER);
    const sum = await call(null, "transparency.summary", {}, "GET");
    expect(sum.body.usd.platformProfit).toBe("0.00000000");
    expect(sum.body.maocoin.exchanging).toBe("100.00000000");
    expect(sum.body.maocoin.tiersIssued[0]).toEqual({ tier: 1, amount: "100000000.00000000" });
    expect(sum.body.price).toBeNull();
  });

  it("freezes through the e-mail link and only an admin can unfreeze", async () => {
    const entry = await enter();
    await enableTotp();
    const link = /freeze\?t=([\w-]+)/.exec(outbox.at(-1)!.text)![1]!;
    expect((await call(null, "security.freeze", { token: link })).body).toEqual({ frozen: true });
    const w = await wallet();
    tick();
    await call(me, "security.sendCode", { action: "address.bind", entry, address: w.address });
    const r = await call(me, "exchange.bindAddress", { entry, address: w.address, wallet: "T", ...(await w.prove(entry)), totpCode: await totp(), emailCode: lastCode() });
    expect(r.body.error.code).toBe("ACCOUNT_FROZEN");
    expect((await call(me, "security.unfreeze", { buyerRef: BUYER })).status).toBe(403);
    expect((await call(admin, "security.unfreeze", { buyerRef: BUYER })).status).toBe(200);
    expect((await call(me, "security.status", {}, "GET")).body.frozen).toBe(false);
  });

  it("removes a lost authenticator only with a passkey, or after an admin review", async () => {
    await enter();
    await enableTotp();
    // 没有通行密钥：不能直接移除，只能申请人工审核
    tick(61);
    await call(me, "security.sendCode", { action: "totp.reset" });
    const code = lastCode();
    expect((await call(me, "security.passkeyOptions", { purpose: "totp.reset" })).body.error.code).toBe("PASSKEY_REQUIRED");
    const review = await call(me, "security.totpResetReview", { emailCode: code });
    expect(review.body.status).toBe("pending");
    expect((await call(me, "security.status", {}, "GET")).body).toMatchObject({ totpEnabled: true, passkeys: 0, resetReview: { status: "pending" } });
    expect((await call(me, "security.resetReviews", {}, "GET")).status).toBe(403);
    const list = await call(admin, "security.resetReviews", {}, "GET");
    expect(list.body.items[0]).toMatchObject({ id: review.body.id, buyerRef: BUYER, email: null });
    const ok = await call(admin, "security.decideReset", { id: review.body.id, decision: "approve", note: "confirmed by order history" });
    expect(new Date(ok.body.holdUntil).getTime() - Date.now()).toBeGreaterThan(6.9 * 86400_000);
    expect((await call(me, "security.status", {}, "GET")).body).toMatchObject({ totpEnabled: false, hold: { reason: "totp.reset.review" }, resetReview: { status: "approved" } });
    expect((await call(admin, "security.decideReset", { id: review.body.id, decision: "reject" })).body.error.code).toBe("INVALID_STATE");
  });

  it("removes the authenticator at once with a passkey assertion", async () => {
    await enter();
    await enableTotp();
    // 开通验证器后，添加通行密钥必须带验证器的码（防止拿到邮箱的人先加自己的通行密钥）
    expect((await call(me, "auth.passkeyRegister", { response: { id: "x" } })).body.error.code).toBe("TOTP_REQUIRED");
    const cred = await addPasskey();
    tick(61);
    await call(me, "security.sendCode", { action: "totp.reset" });
    const code = lastCode();
    // 有通行密钥就不走人工审核
    expect((await call(me, "security.totpResetReview", { emailCode: code })).body.error.code).toBe("USE_PASSKEY");
    const options = (await call(me, "security.passkeyOptions", { purpose: "totp.reset" })).body;
    expect(options.userVerification).toBe("required");
    const r = await call(me, "security.totpReset", { emailCode: code, passkey: await cred.sign(options.challenge) });
    expect(r.status).toBe(200);
    expect((await call(me, "security.status", {}, "GET")).body).toMatchObject({ totpEnabled: false, hold: { reason: "totp.reset" } });
  });

  it("never lets an agent or another buyer use the exchange", async () => {
    const agent: Actor = { kind: "agent", id: "agt", mandateId: "m", onBehalfOf: `buyer:${BUYER}` };
    expect((await call(agent, "exchange.ticket")).status).toBe(403);
    expect((await call(agent, "security.status", {}, "GET")).status).toBe(403);
    const t = await call(me, "exchange.ticket");
    const other: Actor = { kind: "buyer", id: "byr_other" };
    expect((await call(other, "exchange.enter", { ticket: t.body.ticket })).body.error.code).toBe("ENTRY_REQUIRED");
    // 票据 60 秒后失效
    const t2 = await call(me, "exchange.ticket");
    tick(61);
    expect((await call(me, "exchange.enter", { ticket: t2.body.ticket })).body.error.code).toBe("ENTRY_REQUIRED");
  });
});

describe("totp", () => {
  it("matches the RFC 6238 test vectors (SHA-1, 6 digits)", async () => {
    const secret = new TextEncoder().encode("12345678901234567890");
    expect(await totpAt(secret, Math.floor(59 / 30))).toBe("287082");
    expect(await totpAt(secret, Math.floor(1111111109 / 30))).toBe("081804");
    expect(await totpAt(secret, Math.floor(2000000000 / 30))).toBe("279037");
  });
});
