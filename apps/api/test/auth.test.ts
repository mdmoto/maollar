import type { Db } from "@maollar/core";
import { signRequest, toBase64url } from "@maollar/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createSession } from "../src/auth/human.js";
import { OPERATIONS } from "../src/operations/index.js";
import { testDb, testServices, type Outbox } from "./helpers.js";

/**
 * 真实认证流程（不替换 authenticate）：邮箱验证码、会话、通行密钥、AI 签名请求。
 */
let db: Db;
let outbox: Outbox;
let app: ReturnType<typeof createApp>;
const BASE = "http://localhost";

beforeEach(async () => {
  db = await testDb();
  outbox = [];
  const services = testServices(outbox);
  app = createApp({ version: "test", operations: OPERATIONS, db: () => db, services: () => services });
});

let n = 0;
async function call(op: string, input: unknown, opts: { token?: string; method?: "GET" | "POST"; key?: boolean } = {}) {
  const method = opts.method ?? "POST";
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (method === "POST" && opts.key !== false) headers["idempotency-key"] = `k${++n}`;
  const url = method === "GET" ? `${BASE}/v1/${op}?${new URLSearchParams(input as Record<string, string>)}` : `${BASE}/v1/${op}`;
  const res = await app.request(url, { method, headers, ...(method === "POST" ? { body: JSON.stringify(input) } : {}) });
  return { status: res.status, body: (await res.json()) as any };
}

async function login(email: string, accountId?: string) {
  await call("auth.requestCode", { email });
  const code = /(\d{6})/.exec(outbox.at(-1)!.text)![1]!;
  const r = await call("auth.verifyCode", { email, code, ...(accountId ? { accountId } : {}) });
  expect(r.status).toBe(200);
  return r.body.token as string;
}

async function agentKeys() {
  const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  return { privateKey: keys.privateKey, publicKey: toBase64url(raw) };
}

/** AI 按 RFC 9421 签名后发请求 */
async function signed(privateKey: CryptoKey, mandateId: string, op: string, input: unknown, opts: { tamper?: boolean; at?: number } = {}) {
  const url = `${BASE}/v1/${op}`;
  const body = JSON.stringify(input);
  const sig = await signRequest({ method: "POST", url, body }, privateKey, mandateId, opts.at);
  const res = await app.request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": `a${++n}`, ...sig },
    body: opts.tamper ? body.replace("杯", "壶") : body,
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function bootstrapSupplier() {
  const admin = await login("adam@maollar.test");
  const { partnerId } = (await call("partner.register", { name: "Sourcing partner", email: "partner@maollar.test" }, { token: admin })).body;
  const partner = await login("partner@maollar.test");
  const { supplierId } = (await call("supplier.invite", { email: "Boss@Factory.test" }, { token: partner })).body;
  const boss = await login("boss@factory.test");
  return { admin, partner, partnerId, supplierId, boss };
}

describe("e-mail code sign-in", () => {
  it("signs in an admin from configuration and a partner and supplier from the event log", async () => {
    const { supplierId, boss } = await bootstrapSupplier();
    expect((await call("supplier.join", { supplierId }, { token: boss })).status).toBe(200);
    expect(outbox.map((m) => m.to)).toEqual(["adam@maollar.test", "partner@maollar.test", "boss@factory.test"]);
  });

  it("does not reveal whether an e-mail has an account", async () => {
    const r = await call("auth.requestCode", { email: "nobody@example.com" });
    expect(r.body).toEqual({ sent: true });
    expect(outbox).toHaveLength(0);
  });

  it("rate-limits codes and locks a code after five wrong attempts", async () => {
    await call("auth.requestCode", { email: "adam@maollar.test" });
    expect((await call("auth.requestCode", { email: "adam@maollar.test" })).body.error.code).toBe("RATE_LIMITED");
    const code = /(\d{6})/.exec(outbox[0]!.text)![1]!;
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) expect((await call("auth.verifyCode", { email: "adam@maollar.test", code: wrong })).status).toBe(401);
    expect((await call("auth.verifyCode", { email: "adam@maollar.test", code })).body.error.code).toBe("INVALID_CREDENTIALS");
  });

  it("asks which account to use when one e-mail has several", async () => {
    const admin = await login("adam@maollar.test");
    const { body } = await call("partner.register", { name: "Adam as partner", email: "adam@maollar.test" }, { token: admin });
    // 新验证码需间隔 60 秒，测试中直接清掉之前的验证码记录
    await db.query("DELETE FROM auth_codes");
    await call("auth.requestCode", { email: "adam@maollar.test" });
    const code = /(\d{6})/.exec(outbox.at(-1)!.text)![1]!;
    const choice = await call("auth.verifyCode", { email: "adam@maollar.test", code });
    expect(choice.body.error.code).toBe("ACCOUNT_CHOICE_REQUIRED");
    expect(choice.body.error.detail.accounts.map((a: any) => a.accountId)).toEqual([`partner:${body.partnerId}`, "admin:adam"]);
    const ok = await call("auth.verifyCode", { email: "adam@maollar.test", code, accountId: `partner:${body.partnerId}` });
    expect(ok.body.account.kind).toBe("partner");
  });

  it("ends a session on logout and rejects bad tokens instead of treating them as anonymous", async () => {
    const admin = await login("adam@maollar.test");
    expect((await call("auth.logout", {}, { token: admin })).status).toBe(200);
    const after = await call("rules.get", {}, { token: admin, method: "GET" });
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe("INVALID_SESSION");
  });
});

describe("AI agents with mandates (RFC 9421)", () => {
  it("lets a supplier's AI list products by signing requests, but never attest", async () => {
    const { supplierId, boss } = await bootstrapSupplier();
    await call("supplier.join", { supplierId }, { token: boss });
    const keys = await agentKeys();
    const issued = await call("mandate.issue", { agentName: "Maollar intake AI", agentKey: keys.publicKey, scopes: ["catalog.write"], expiresInDays: 30 }, { token: boss });
    expect(issued.status).toBe(200);
    const { mandateId, agentId } = issued.body;

    const me = (await app.request(`${BASE}/v1/auth.me`, { headers: await signRequest({ method: "GET", url: `${BASE}/v1/auth.me` }, keys.privateKey, mandateId) })).json();
    expect(await me).toEqual({ kind: "agent", id: agentId, mandateId, onBehalfOf: `supplier:${supplierId}`, scopes: ["catalog.write"] });

    const draft = await signed(keys.privateKey, mandateId, "product.draft", { supplierId, title: { zh: "保温杯" }, category: "home.kitchen", description: { zh: "保温杯" } });
    expect(draft.status).toBe(200);
    const { rows } = await db.query<{ actor: any }>("SELECT actor FROM events WHERE type = 'ProductDrafted'");
    expect(rows[0]!.actor).toEqual({ kind: "agent", id: agentId, mandateId, onBehalfOf: `supplier:${supplierId}` });

    const attest = await signed(keys.privateKey, mandateId, "supplier.attest", { supplierId, contentHash: "0".repeat(64) });
    expect(attest.status).toBe(403);
    const other = await signed(keys.privateKey, mandateId, "product.draft", { supplierId: "sup_someone_else", title: { zh: "x" }, category: "home", description: { zh: "x" } });
    expect(other.status).toBe(403);
  });

  it("rejects tampered bodies, stale signatures and revoked mandates", async () => {
    const { supplierId, boss } = await bootstrapSupplier();
    await call("supplier.join", { supplierId }, { token: boss });
    const keys = await agentKeys();
    const { mandateId } = (await call("mandate.issue", { agentName: "bot", agentKey: keys.publicKey, scopes: ["catalog.write"] }, { token: boss })).body;
    const input = { supplierId, title: { zh: "保温杯" }, category: "home", description: { zh: "保温杯" } };

    const tampered = await signed(keys.privateKey, mandateId, "product.draft", input, { tamper: true });
    expect(tampered.body.error).toMatchObject({ code: "INVALID_SIGNATURE", message: "content-digest does not match the body" });
    const stale = await signed(keys.privateKey, mandateId, "product.draft", input, { at: Math.floor(Date.now() / 1000) - 3600 });
    expect(stale.body.error.code).toBe("INVALID_SIGNATURE");
    const impostor = await agentKeys();
    expect((await signed(impostor.privateKey, mandateId, "product.draft", input)).body.error.message).toBe("signature does not verify");

    await call("mandate.revoke", { mandateId }, { token: boss });
    expect((await signed(keys.privateKey, mandateId, "product.draft", input)).body.error.code).toBe("MANDATE_REVOKED");
  });

  it("lets a buyer's AI see who it acts for, but not touch the catalogue", async () => {
    await call("auth.requestCode", { email: "shopper@example.test", signup: true });
    const code = /(\d{6})/.exec(outbox.at(-1)!.text)![1]!;
    const buyer = (await call("auth.verifyCode", { email: "shopper@example.test", code, signup: true })).body;
    const keys = await agentKeys();
    const { mandateId } = (await call("mandate.issue", { agentName: "shopping bot", agentKey: keys.publicKey, scopes: ["orders.place"] }, { token: buyer.token })).body;
    const me = await (await app.request(`${BASE}/v1/auth.me`, { headers: await signRequest({ method: "GET", url: `${BASE}/v1/auth.me` }, keys.privateKey, mandateId) })).json();
    expect(me).toMatchObject({ kind: "agent", mandateId, onBehalfOf: buyer.account.accountId, scopes: ["orders.place"] });
    // AI 拿不到买家的邮箱；买家自己登录时能看到当前是哪个邮箱
    expect((me as { email?: string }).email).toBeUndefined();
    expect((await call("auth.me", {}, { token: buyer.token, method: "GET" })).body.email).toMatch(/@/);
    const mine = await app.request(`${BASE}/v1/orders.listMine`, { headers: await signRequest({ method: "GET", url: `${BASE}/v1/orders.listMine` }, keys.privateKey, mandateId) });
    expect(mine.status).toBe(200);
    expect((await signed(keys.privateKey, mandateId, "product.draft", { supplierId: "sup_x", title: { zh: "x" }, category: "home", description: { zh: "x" } })).body.error.code).toBe("SCOPE_REQUIRED");
  });

  it("only grants scopes the principal may give and only to human principals", async () => {
    const { supplierId, boss, partner } = await bootstrapSupplier();
    await call("supplier.join", { supplierId }, { token: boss });
    const keys = await agentKeys();
    expect((await call("mandate.issue", { agentName: "bot", agentKey: keys.publicKey, scopes: ["orders.place"] }, { token: boss })).body.error.code).toBe("FORBIDDEN");
    expect((await call("mandate.issue", { agentName: "bot", agentKey: keys.publicKey, scopes: ["catalog.write"] }, { token: partner })).status).toBe(403);
  });
});

// ---------- 通行密钥：软件模拟的验证器 ----------

function cbor(value: unknown): Uint8Array {
  const out: number[] = [];
  const head = (major: number, n: number) => {
    if (n < 24) out.push((major << 5) | n);
    else if (n < 256) out.push((major << 5) | 24, n);
    else out.push((major << 5) | 25, n >> 8, n & 255);
  };
  const enc = (v: unknown) => {
    if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
    if (typeof v === "string") {
      const b = new TextEncoder().encode(v);
      head(3, b.length);
      return out.push(...b);
    }
    if (v instanceof Uint8Array) {
      head(2, v.length);
      return out.push(...v);
    }
    const entries = v instanceof Map ? [...v.entries()] : Object.entries(v as object);
    head(5, entries.length);
    for (const [k, x] of entries) {
      enc(k);
      enc(x);
    }
  };
  enc(value);
  return new Uint8Array(out);
}

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, (o += p.length) - p.length);
  return out;
};
const sha = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource));
const b64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));

function der(raw: Uint8Array) {
  const int = (x: Uint8Array) => {
    let i = 0;
    while (i < x.length - 1 && x[i] === 0) i++;
    const v = x.slice(i);
    return v[0]! & 0x80 ? concat(new Uint8Array([2, v.length + 1, 0]), v) : concat(new Uint8Array([2, v.length]), v);
  };
  const body = concat(int(raw.slice(0, 32)), int(raw.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

async function softAuthenticator(origin: string, rpId: string) {
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
  const credId = crypto.getRandomValues(new Uint8Array(16));
  const rpIdHash = await sha(new TextEncoder().encode(rpId));
  let counter = 0;
  const id = toBase64url(credId);
  return {
    async create(challenge: string) {
      const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, b64u(jwk.x!)], [-3, b64u(jwk.y!)]]));
      const authData = concat(rpIdHash, new Uint8Array([0x45, 0, 0, 0, 0]), new Uint8Array(16), new Uint8Array([0, credId.length]), credId, cose);
      const clientData = new TextEncoder().encode(JSON.stringify({ type: "webauthn.create", challenge, origin, crossOrigin: false }));
      return {
        id,
        rawId: id,
        type: "public-key",
        response: { clientDataJSON: toBase64url(clientData), attestationObject: toBase64url(cbor({ fmt: "none", attStmt: {}, authData })), transports: ["internal"] },
        clientExtensionResults: {},
      };
    },
    async get(challenge: string) {
      counter++;
      const authData = concat(rpIdHash, new Uint8Array([0x05, 0, 0, 0, counter]));
      const clientData = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false }));
      const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, concat(authData, await sha(clientData))));
      return {
        id,
        rawId: id,
        type: "public-key",
        response: { clientDataJSON: toBase64url(clientData), authenticatorData: toBase64url(authData), signature: toBase64url(der(sig)) },
        clientExtensionResults: {},
      };
    },
  };
}

describe("passkeys", () => {
  it("registers a passkey after a code sign-in and signs in with it afterwards", async () => {
    const { supplierId, boss } = await bootstrapSupplier();
    const device = await softAuthenticator("http://localhost:5173", "localhost");

    const regOptions = (await call("auth.passkeyRegisterOptions", {}, { token: boss })).body;
    expect(regOptions.rp).toEqual({ name: "Maollar test", id: "localhost" });
    const reg = await call("auth.passkeyRegister", { response: await device.create(regOptions.challenge) }, { token: boss });
    expect(reg.status).toBe(200);

    const loginOptions = (await call("auth.passkeyLoginOptions", {})).body;
    const session = await call("auth.passkeyLogin", { response: await device.get(loginOptions.challenge) });
    expect(session.status).toBe(200);
    expect(session.body.account).toEqual({ accountId: `supplier:${supplierId}`, kind: "supplier", principalId: supplierId });
    expect((await call("supplier.join", { supplierId }, { token: session.body.token })).status).toBe(200);

    // 同一个挑战不能用两次
    const replay = await call("auth.passkeyLogin", { response: await device.get(loginOptions.challenge) });
    expect(replay.body.error.code).toBe("INVALID_CHALLENGE");
  });

  it("makes admins confirm with a passkey before using the console, and blocks adding passkeys with only an email code", async () => {
    const services = testServices(outbox);
    services.auth.adminPasskeyRequired = true;
    app = createApp({ version: "test", operations: OPERATIONS, db: () => db, services: () => services });
    const device = await softAuthenticator("http://localhost:5173", "localhost");

    // 第一步：邮箱验证码登录。后台操作被拒，只能确认身份或添加第一把通行密钥
    const first = await login("adam@maollar.test", "admin:adam");
    expect((await call("admin.overview", {}, { token: first, method: "GET" })).body.error.code).toBe("PASSKEY_REQUIRED");
    expect((await call("auth.me", {}, { token: first, method: "GET" })).body).toMatchObject({ kind: "admin", signedInWith: "email_code", passkeyRequired: true, hasPasskey: false });
    const regOptions = (await call("auth.passkeyRegisterOptions", {}, { token: first })).body;
    expect((await call("auth.passkeyRegister", { response: await device.create(regOptions.challenge) }, { token: first })).status).toBe(200);
    expect(outbox.at(-1)!.subject).toMatch(/通行密钥/);

    // 已经有通行密钥后，光凭邮箱验证码不能再加（拿到邮箱的人加不了自己的）
    // （同一邮箱一分钟只能要一次验证码，这里直接建一个"验证码登录"的会话）
    const stolen = (await createSession(db, services.auth, { accountId: "admin:adam", kind: "admin", principalId: "adam" } as never, "email_code")).token;
    expect((await call("auth.passkeyRegisterOptions", {}, { token: stolen })).body.error.code).toBe("PASSKEY_REQUIRED");
    expect((await call("admin.overview", {}, { token: stolen, method: "GET" })).body.error.code).toBe("PASSKEY_REQUIRED");

    // 第二步：用通行密钥登录后才能用后台，也能再添加通行密钥
    const loginOptions = (await call("auth.passkeyLoginOptions", {})).body;
    const confirmed = await call("auth.passkeyLogin", { response: await device.get(loginOptions.challenge), accountId: "admin:adam" });
    expect(confirmed.body.account.accountId).toBe("admin:adam");
    const token = confirmed.body.token as string;
    expect((await call("admin.overview", {}, { token, method: "GET" })).status).toBe(200);
    expect((await call("auth.me", {}, { token, method: "GET" })).body).toMatchObject({ signedInWith: "passkey", passkeyRequired: false, hasPasskey: true });
    expect((await call("auth.passkeyRegisterOptions", {}, { token })).status).toBe(200);

    // 不强制时（例如后台还不在通行密钥域名下）照旧可用，避免把管理员锁在外面
    services.auth.adminPasskeyRequired = false;
    expect((await call("admin.overview", {}, { token: stolen, method: "GET" })).status).toBe(200);
  });

  it("rejects a passkey response from another origin", async () => {
    const { boss } = await bootstrapSupplier();
    const phishing = await softAuthenticator("https://maollar-login.example", "localhost");
    const regOptions = (await call("auth.passkeyRegisterOptions", {}, { token: boss })).body;
    const reg = await call("auth.passkeyRegister", { response: await phishing.create(regOptions.challenge) }, { token: boss });
    expect(reg.body.error.code).toBe("INVALID_PASSKEY");
  });
});
