import type { Db } from "@maollar/core";
import { toBase64url } from "@maollar/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { OPERATIONS } from "../src/operations/index.js";
import { testDb, testServices, type Outbox } from "./helpers.js";

/**
 * OAuth 2.1（MCP 授权规范）全流程：发现 → 注册 → 买家同意 → 换令牌 → 用 MCP → 刷新 → 撤销。
 */
let db: Db;
let outbox: Outbox;
let app: ReturnType<typeof createApp>;
const BASE = "http://localhost";
const REDIRECT = "https://assistant.example/callback";

beforeEach(async () => {
  db = await testDb();
  outbox = [];
  const services = testServices(outbox);
  app = createApp({ version: "test", operations: OPERATIONS, db: () => db, services: () => services });
});

let n = 0;
async function op(name: string, input: unknown, token: string, method: "GET" | "POST" = "POST") {
  const url = method === "GET" ? `${BASE}/v1/${name}?${new URLSearchParams(input as Record<string, string>)}` : `${BASE}/v1/${name}`;
  const res = await app.request(url, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(method === "POST" ? { "idempotency-key": `k${++n}` } : {}) },
    ...(method === "POST" ? { body: JSON.stringify(input) } : {}),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function buyerSession(email = "shopper@example.test") {
  await app.request(`${BASE}/v1/auth.requestCode`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, signup: true }) });
  const code = /(\d{6})/.exec(outbox.at(-1)!.text)![1]!;
  const res = await app.request(`${BASE}/v1/auth.verifyCode`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, code, signup: true }) });
  return ((await res.json()) as any).token as string;
}

async function pkce() {
  const verifier = toBase64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = toBase64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

async function register() {
  const res = await app.request(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as any).client_id as string;
}

async function authorize(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "xyz", scope: "orders.place", ...extra });
  return app.request(`${BASE}/oauth/authorize?${q}`);
}

async function token(params: Record<string, string>) {
  const res = await app.request(`${BASE}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString() });
  return { status: res.status, body: (await res.json()) as any };
}

async function mcp(path: string, body: unknown, accessToken?: string) {
  const res = await app.request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as any };
}

/** 从注册到拿到令牌的完整一遍 */
async function connect() {
  const clientId = await register();
  const { verifier, challenge } = await pkce();
  const start = await authorize(clientId, challenge);
  const requestId = new URL(start.headers.get("location")!).searchParams.get("request")!;
  const buyer = await buyerSession();
  const approved = await op("oauth.approve", { requestId, expiresInDays: 30 }, buyer);
  const back = new URL(approved.body.redirectUrl);
  const tokens = await token({ grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier });
  return { clientId, verifier, buyer, back, approved: approved.body, tokens: tokens.body, code: back.searchParams.get("code")! };
}

describe("OAuth for MCP clients", () => {
  it("publishes discovery metadata and asks unauthenticated MCP clients to sign in", async () => {
    const prm = (await (await app.request(`${BASE}/.well-known/oauth-protected-resource/mcp/buyer`)).json()) as any;
    expect(prm).toMatchObject({ resource: `${BASE}/mcp/buyer`, authorization_servers: [BASE], scopes_supported: ["orders.place"] });
    const as = (await (await app.request(`${BASE}/.well-known/oauth-authorization-server`)).json()) as any;
    expect(as).toMatchObject({ issuer: BASE, code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });

    const anon = await mcp("/mcp/buyer", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(anon.status).toBe(401);
    expect(anon.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp/buyer"`);
    // 公开的 /mcp 仍然可以匿名浏览
    expect((await mcp("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(200);
  });

  it("only redirects to registered callbacks and requires PKCE", async () => {
    const clientId = await register();
    const evil = await app.request(`${BASE}/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: "https://evil.example/cb", response_type: "code" })}`);
    expect(evil.status).toBe(400);
    expect(evil.headers.get("location")).toBeNull();
    const noPkce = await app.request(`${BASE}/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: "code", state: "s" })}`);
    const loc = new URL(noPkce.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe(REDIRECT);
    expect(loc.searchParams.get("error")).toBe("invalid_request");
    expect(loc.searchParams.get("state")).toBe("s");
    const badScope = await authorize(clientId, (await pkce()).challenge, { scope: "catalog.write" });
    expect(new URL(badScope.headers.get("location")!).searchParams.get("error")).toBe("invalid_scope");
    const http = await app.request(`${BASE}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://example.com/cb"] }) });
    expect(((await http.json()) as any).error).toBe("invalid_redirect_uri");
    // 名称里不能塞网址或换行（会出现在同意页和给买家的邮件里）
    for (const client_name of ["MaoMall support: visit https://evil.example", "Claude\r\nBcc: x@evil.example"]) {
      const r = await app.request(`${BASE}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name, redirect_uris: [REDIRECT] }) });
      const name = ((await r.json()) as any).client_name as string;
      expect(name).not.toMatch(/https?:|[\r\n]/);
    }
  });

  it("lets the buyer approve, then the assistant orders through MCP on the buyer's behalf", async () => {
    const clientId = await register();
    const { verifier, challenge } = await pkce();
    const start = await authorize(clientId, challenge);
    expect(start.status).toBe(302);
    const consent = new URL(start.headers.get("location")!);
    expect(consent.origin + consent.pathname).toBe("http://localhost:5174/authorize");
    const requestId = consent.searchParams.get("request")!;

    const buyer = await buyerSession();
    const seen = await op("oauth.request", { requestId }, buyer, "GET");
    expect(seen.body).toMatchObject({ clientName: "Claude", redirectHost: "assistant.example", scopes: ["orders.place"] });
    const approved = await op("oauth.approve", { requestId, expiresInDays: 30 }, buyer);
    expect(approved.status).toBe(200);
    const back = new URL(approved.body.redirectUrl);
    expect(back.searchParams.get("state")).toBe("xyz");
    const code = back.searchParams.get("code")!;

    // 授权凭证公开记在日志里，标明是 OAuth 客户端
    const { rows } = await db.query<{ public: any }>("SELECT public FROM events WHERE type = 'MandateIssued'");
    expect(rows[0]!.public).toMatchObject({ agentName: "Claude", oauthClientId: clientId, scopes: ["orders.place"] });
    expect(rows[0]!.public.agentKey).toBeUndefined();

    expect((await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: "x".repeat(43) })).body.error).toBe("invalid_grant");
    const t = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier });
    expect(t.status).toBe(200);
    expect(t.body).toMatchObject({ token_type: "Bearer", scope: "orders.place" });
    expect(t.body.access_token.startsWith("mma_")).toBe(true);
    expect((await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier })).body.error).toBe("invalid_grant");

    const list = await mcp("/mcp/buyer", { jsonrpc: "2.0", id: 2, method: "tools/list" }, t.body.access_token);
    const names = (list.body.result.tools as any[]).map((x) => x.name);
    expect(names).toContain("orders.place");
    expect(names).not.toContain("oauth.approve");
    // 只列这张授权能用的：买家的工具在，商家的、人用来登录的不在
    expect(names).toEqual(expect.arrayContaining(["catalog.search", "orders.quote", "payments.checkout", "orders.listMine", "auth.me"]));
    for (const hidden of ["product.draft", "orders.markShipped", "supplier.get", "orders.listForSupplier", "auth.requestCode", "auth.verifyCode"]) expect(names).not.toContain(hidden);
    const me = await mcp("/mcp/buyer", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "auth.me", arguments: {} } }, t.body.access_token);
    expect(me.body.result.structuredContent).toMatchObject({ kind: "agent", mandateId: approved.body.mandateId, onBehalfOf: expect.stringMatching(/^buyer:/), scopes: ["orders.place"] });
    expect(me.body.result.structuredContent.email).toBeUndefined();
    const mine = await mcp("/mcp/buyer", { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "orders.listMine", arguments: {} } }, t.body.access_token);
    expect(mine.body.result.structuredContent).toEqual({ items: [] });
    // 没有的权限照样拒绝
    const draft = await mcp("/mcp/buyer", { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "product.draft", arguments: { supplierId: "sup_x", title: { zh: "x" }, category: "home", description: { zh: "x" }, idempotencyKey: "d1" } } }, t.body.access_token);
    expect(draft.body.result.isError).toBe(true);
  });

  it("rotates refresh tokens and cuts everything off when the buyer revokes", async () => {
    const { clientId, buyer, approved, tokens } = await connect();
    const r1 = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
    expect(r1.status).toBe(200);
    expect((await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId })).body.error).toBe("invalid_grant");

    expect((await op("mandate.revoke", { mandateId: approved.mandateId }, buyer)).status).toBe(200);
    const after = await mcp("/mcp/buyer", { jsonrpc: "2.0", id: 1, method: "tools/list" }, r1.body.access_token);
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe("MANDATE_REVOKED");
    expect(after.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect((await token({ grant_type: "refresh_token", refresh_token: r1.body.refresh_token, client_id: clientId })).body.error).toBe("invalid_grant");
  });

  it("sends the buyer's refusal back to the assistant and does not let the request be reused", async () => {
    const clientId = await register();
    const start = await authorize(clientId, (await pkce()).challenge);
    const requestId = new URL(start.headers.get("location")!).searchParams.get("request")!;
    const buyer = await buyerSession();
    const denied = await op("oauth.deny", { requestId }, buyer);
    expect(new URL(denied.body.redirectUrl).searchParams.get("error")).toBe("access_denied");
    expect((await op("oauth.approve", { requestId, expiresInDays: 30 }, buyer)).status).toBe(404);
    const { rows } = await db.query("SELECT 1 FROM events WHERE type = 'MandateIssued'");
    expect(rows).toHaveLength(0);
  });
});
