import type { Db } from "@maollar/core";
import { toBase64url } from "@maollar/shared";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { OPERATIONS } from "../src/operations/index.js";
import { testDb, testServices, type Outbox } from "./helpers.js";

/** 模拟 Google / Apple：自己生成 RSA 密钥签 ID Token，JWKS 由模拟的 fetch 返回 */
let keys: CryptoKeyPair;
let jwk: JsonWebKey;
const oidcFetch = (async () => new Response(JSON.stringify({ keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }] }))) as unknown as typeof fetch;

async function idToken(claims: Record<string, unknown>, signer = keys.privateKey) {
  const enc = (o: unknown) => toBase64url(new TextEncoder().encode(JSON.stringify(o)));
  const head = enc({ alg: "RS256", kid: "k1", typ: "JWT" });
  const body = enc({ iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600, ...claims });
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signer, new TextEncoder().encode(`${head}.${body}`)));
  return `${head}.${body}.${toBase64url(sig)}`;
}

let db: Db;
let outbox: Outbox;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  keys = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  jwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
});

beforeEach(async () => {
  db = await testDb();
  outbox = [];
  const services = testServices(outbox, undefined, oidcFetch);
  app = createApp({ version: "test", operations: OPERATIONS, db: () => db, services: () => services });
});

async function call(op: string, input: unknown, token?: string) {
  const headers: Record<string, string> = { "content-type": "application/json", "idempotency-key": crypto.randomUUID() };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await app.request(`/v1/${op}`, { method: "POST", headers, body: JSON.stringify(input) });
  return { status: res.status, body: (await res.json()) as any };
}

const google = { iss: "https://accounts.google.com", aud: "google-client.apps.googleusercontent.com" };
const apple = { iss: "https://appleid.apple.com", aud: "com.maollar.web" };

describe("buyer sign-up and sign-in", () => {
  it("creates a buyer on first e-mail code sign-in when signup is requested", async () => {
    await call("auth.requestCode", { email: "Alice@Example.com", signup: true });
    expect(outbox).toHaveLength(1);
    const code = /(\d{6})/.exec(outbox[0]!.text)![1]!;
    const s = await call("auth.verifyCode", { email: "alice@example.com", code, signup: true });
    expect(s.body.account.kind).toBe("buyer");
    const { rows } = await db.query<{ public: any }>("SELECT public FROM events WHERE type = 'BuyerRegistered'");
    expect(JSON.stringify(rows)).not.toContain("alice@");
  });

  it("signs in with Google, creating the buyer once and recognising them afterwards", async () => {
    const login = async () => {
      const { nonce } = (await call("auth.oauthNonce", {})).body;
      return call("auth.oauthLogin", { provider: "google", nonce, idToken: await idToken({ ...google, sub: "g-123", email: "bob@gmail.com", email_verified: true, nonce }) });
    };
    const a = await login();
    const b = await login();
    expect(a.status).toBe(200);
    expect(a.body.account.kind).toBe("buyer");
    expect(b.body.account.accountId).toBe(a.body.account.accountId);
    expect((await db.query("SELECT * FROM events WHERE type = 'BuyerRegistered'")).rows).toHaveLength(1);
  });

  it("links Apple to an existing buyer with the same verified e-mail, and accepts a hashed nonce", async () => {
    await call("auth.requestCode", { email: "carol@icloud.com", signup: true });
    const code = /(\d{6})/.exec(outbox[0]!.text)![1]!;
    const byEmail = (await call("auth.verifyCode", { email: "carol@icloud.com", code, signup: true })).body.account;
    const { nonce } = (await call("auth.oauthNonce", {})).body;
    const hashed = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(nonce)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const r = await call("auth.oauthLogin", { provider: "apple", nonce, idToken: await idToken({ ...apple, sub: "a-1", email: "carol@icloud.com", email_verified: "true", nonce: hashed }) });
    expect(r.body.account.accountId).toBe(byEmail.accountId);
    expect((await db.query("SELECT * FROM identities")).rows).toEqual([expect.objectContaining({ provider: "apple", subject: "a-1", account_id: byEmail.accountId })]);
  });

  it("gives an admin e-mail its own buyer account on the buyer site, and keeps the admin sign-in separate", async () => {
    const admin = "adam@maollar.test"; // helpers.ts 里配置的管理员
    const { nonce } = (await call("auth.oauthNonce", {})).body;
    const g = await call("auth.oauthLogin", { provider: "google", nonce, kinds: ["buyer"], idToken: await idToken({ ...google, sub: "g-admin", email: admin, email_verified: true, nonce }) });
    expect(g.status).toBe(200);
    expect(g.body.account.kind).toBe("buyer");
    // 同一个 Google 身份再次在买家端登录：还是这个买家
    const n2 = (await call("auth.oauthNonce", {})).body.nonce;
    const again = await call("auth.oauthLogin", { provider: "google", nonce: n2, kinds: ["buyer"], idToken: await idToken({ ...google, sub: "g-admin", email: admin, email_verified: true, nonce: n2 }) });
    expect(again.body.account.accountId).toBe(g.body.account.accountId);
    // 后台用验证码登录：只看管理员账号，不会因为多了一个买家账号而要求选择
    await call("auth.requestCode", { email: admin });
    const code = /(\d{6})/.exec(outbox.at(-1)!.text)![1]!;
    const a = await call("auth.verifyCode", { email: admin, code, kinds: ["admin"] });
    expect(a.body.account.kind).toBe("admin");
    // 只要管理员账号的入口不会注册买家
    const n3 = (await call("auth.oauthNonce", {})).body.nonce;
    const stranger = await call("auth.oauthLogin", { provider: "google", nonce: n3, kinds: ["admin"], idToken: await idToken({ ...google, sub: "g-new", email: "new@gmail.com", email_verified: true, nonce: n3 }) });
    expect(stranger.status).toBe(401);
  });

  it("rejects replayed nonces, foreign audiences, forged signatures and expired tokens", async () => {
    const fresh = async () => (await call("auth.oauthNonce", {})).body.nonce as string;
    let nonce = await fresh();
    const token = await idToken({ ...google, sub: "g-1", nonce });
    expect((await call("auth.oauthLogin", { provider: "google", nonce, idToken: token })).status).toBe(200);
    expect((await call("auth.oauthLogin", { provider: "google", nonce, idToken: token })).body.error.code).toBe("INVALID_CHALLENGE");

    nonce = await fresh();
    expect((await call("auth.oauthLogin", { provider: "google", nonce, idToken: await idToken({ ...google, aud: "someone-else", sub: "g-1", nonce }) })).body.error.message).toBe("wrong audience");
    nonce = await fresh();
    const other = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    expect((await call("auth.oauthLogin", { provider: "google", nonce, idToken: await idToken({ ...google, sub: "g-1", nonce }, other.privateKey) })).body.error.message).toBe("bad signature");
    nonce = await fresh();
    expect((await call("auth.oauthLogin", { provider: "google", nonce, idToken: await idToken({ ...google, sub: "g-1", nonce, exp: 1 }) })).body.error.message).toBe("token expired");
    nonce = await fresh();
    expect((await call("auth.oauthLogin", { provider: "apple", nonce, idToken: await idToken({ ...google, sub: "g-1", nonce }) })).body.error.message).toBe("wrong issuer");
  });

  it("does not let an unverified e-mail take over an existing account", async () => {
    await call("auth.requestCode", { email: "dave@example.com", signup: true });
    const code = /(\d{6})/.exec(outbox[0]!.text)![1]!;
    const owner = (await call("auth.verifyCode", { email: "dave@example.com", code, signup: true })).body.account;
    const { nonce } = (await call("auth.oauthNonce", {})).body;
    const r = await call("auth.oauthLogin", { provider: "google", nonce, idToken: await idToken({ ...google, sub: "g-evil", email: "dave@example.com", email_verified: false, nonce }) });
    expect(r.body.account.accountId).not.toBe(owner.accountId);
  });
});
