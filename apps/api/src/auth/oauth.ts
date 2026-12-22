import type { Actor, Db } from "@maollar/core";
import { domainKernel, getMandate, GRANTABLE_SCOPES, mandateCommands } from "@maollar/domain";
import { sha256Hex, toBase64url } from "@maollar/shared";
import { ApiError } from "../protocol/registry.js";
import type { AuthConfig } from "./config.js";

/**
 * OAuth 2.1 授权服务器，按 MCP 授权规范（2025-06-18）实现，让 ChatGPT、Claude 等主流 AI 助手
 * 经买家在猫楽商城页面上同意后替买家办事：
 * - 受保护资源元数据（RFC 9728）、授权服务器元数据（RFC 8414）、动态客户端注册（RFC 7591）；
 * - 只支持授权码 + PKCE（S256），公开客户端，没有客户端密钥；
 * - 买家同意即签发一张授权凭证（MandateIssued，公开记在日志里），令牌只是这张凭证的钥匙：
 *   凭证被撤销或到期，所有令牌立即失效；
 * - 令牌和授权码只存哈希。
 */

export const ACCESS_TTL_S = 3600;
const REQUEST_TTL_S = 600;
const CODE_TTL_S = 120;
const ACCESS_PREFIX = "mma_";
const REFRESH_PREFIX = "mmr_";

export const BUYER_MCP_PATH = "/mcp/buyer";

const random = (bytes = 32) => toBase64url(crypto.getRandomValues(new Uint8Array(bytes)));
const hash = (s: string) => sha256Hex(s);
const newId = (prefix: string) => `${prefix}_${random(12)}`;

export class OAuthError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(description);
  }
}

/** 买家能授予 AI 的权限；余额付款没开放时不出现在可选范围里 */
export function oauthScopes(walletEnabled: boolean) {
  return (GRANTABLE_SCOPES.buyer ?? []).filter((s) => walletEnabled || s !== "wallet.pay");
}

export function protectedResourceMetadata(origin: string, scopes: string[]) {
  return {
    resource: `${origin}${BUYER_MCP_PATH}`,
    authorization_servers: [origin],
    scopes_supported: scopes,
    bearer_methods_supported: ["header"],
    resource_name: "MaoMall 猫楽商城",
    resource_documentation: "https://github.com/mdmoto/maollar",
  };
}

export function authorizationServerMetadata(origin: string, scopes: string[]) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: scopes,
    service_documentation: "https://github.com/mdmoto/maollar",
  };
}

/** 回调地址只接受 https，或本机回环地址上的 http（桌面客户端） */
function validRedirect(u: string) {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export async function registerClient(db: Db, body: Record<string, unknown>) {
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10 || !uris.every((u) => typeof u === "string" && u.length <= 2000 && validRedirect(u))) {
    throw new OAuthError("invalid_redirect_uri", "redirect_uris must be 1–10 https (or loopback http) URLs without fragments");
  }
  const method = body.token_endpoint_auth_method ?? "none";
  if (method !== "none") throw new OAuthError("invalid_client_metadata", "only public clients (token_endpoint_auth_method=none) are supported");
  // 名称谁都能填，会出现在同意页和给买家的邮件里：去掉控制字符，不允许网址，避免被拿来冒充或塞钓鱼链接
  const raw = typeof body.client_name === "string" ? body.client_name.replace(/[\p{C}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60) : "";
  const name = raw && !/(:\/\/|www\.|\.[a-z]{2,}\/)/i.test(raw) ? raw : "AI assistant";
  const clientId = newId("mmc");
  const issuedAt = Math.floor(Date.now() / 1000);
  await db.query("INSERT INTO oauth_clients (client_id, name, redirect_uris) VALUES ($1, $2, $3::jsonb)", [clientId, name, JSON.stringify(uris)]);
  return {
    client_id: clientId,
    client_id_issued_at: issuedAt,
    client_name: name,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

type Client = { clientId: string; name: string; redirectUris: string[] };
async function getClient(db: Db, clientId: string): Promise<Client | null> {
  const { rows } = await db.query<{ client_id: string; name: string; redirect_uris: unknown }>("SELECT * FROM oauth_clients WHERE client_id = $1", [clientId]);
  const r = rows[0];
  if (!r) return null;
  return { clientId: r.client_id, name: r.name, redirectUris: (typeof r.redirect_uris === "string" ? JSON.parse(r.redirect_uris) : r.redirect_uris) as string[] };
}

function withParams(uri: string, params: Record<string, string | undefined>) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

/**
 * GET /oauth/authorize：校验后把买家送到买家端的同意页。
 * 客户端或回调地址不对时不能跳回去（防止开放重定向），直接给出错误页；其余错误按规范带回回调地址。
 */
export async function startAuthorization(db: Db, cfg: AuthConfig, origin: string, q: URLSearchParams, scopes: string[]) {
  if (!cfg.consentUrl) return { page: { status: 503, message: "OAuth sign-in is not enabled on this server." } };
  const client = await getClient(db, q.get("client_id") ?? "");
  if (!client) return { page: { status: 400, message: "Unknown client_id. Register the client first." } };
  const redirectUri = q.get("redirect_uri") ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : "");
  if (!client.redirectUris.includes(redirectUri)) return { page: { status: 400, message: "redirect_uri is not registered for this client." } };

  const state = q.get("state") ?? undefined;
  const back = (error: string, description: string) => ({ redirect: withParams(redirectUri, { error, error_description: description, state }) });
  if (q.get("response_type") !== "code") return back("unsupported_response_type", "only response_type=code is supported");
  const challenge = q.get("code_challenge") ?? "";
  if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) return back("invalid_request", "PKCE with code_challenge_method=S256 is required");
  const asked = (q.get("scope") ?? "").split(" ").filter(Boolean);
  const wanted = asked.length ? asked : ["orders.place"];
  if (wanted.some((s) => !scopes.includes(s))) return back("invalid_scope", `supported scopes: ${scopes.join(" ")}`);
  const resource = q.get("resource") ?? undefined;
  if (resource && ![`${origin}${BUYER_MCP_PATH}`, `${origin}/mcp`, origin].includes(resource.replace(/\/$/, ""))) return back("invalid_target", "unknown resource");

  const id = newId("oar");
  await db.query(
    `INSERT INTO oauth_requests (id, client_id, redirect_uri, code_challenge, scopes, state, resource, expires_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
    [id, client.clientId, redirectUri, challenge, JSON.stringify([...new Set(wanted)].sort()), state ?? null, resource ?? null, new Date(Date.now() + REQUEST_TTL_S * 1000).toISOString()],
  );
  return { redirect: withParams(cfg.consentUrl, { request: id }) };
}

type PendingRequest = { id: string; clientId: string; clientName: string; redirectUri: string; scopes: string[]; state: string | null; expiresAt: string };

async function pending(db: Db, requestId: string): Promise<PendingRequest> {
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT r.*, c.name AS client_name FROM oauth_requests r JOIN oauth_clients c ON c.client_id = r.client_id WHERE r.id = $1`,
    [requestId],
  );
  const r = rows[0];
  if (!r || r.consumed_at || r.code_hash || new Date(r.expires_at as string).getTime() < Date.now()) {
    throw new ApiError(404, "NOT_FOUND", "this sign-in request has expired or was already used; start again from your assistant");
  }
  return {
    id: String(r.id),
    clientId: String(r.client_id),
    clientName: String(r.client_name),
    redirectUri: String(r.redirect_uri),
    scopes: (typeof r.scopes === "string" ? JSON.parse(r.scopes) : r.scopes) as string[],
    state: (r.state as string | null) ?? null,
    expiresAt: new Date(r.expires_at as string).toISOString(),
  };
}

/** 同意页读取：哪个 AI、要哪些权限、同意后回到哪里 */
export async function describeRequest(db: Db, requestId: string) {
  const r = await pending(db, requestId);
  return { clientName: r.clientName, redirectHost: new URL(r.redirectUri).host, scopes: r.scopes, expiresAt: r.expiresAt };
}

/** 买家同意：签发授权凭证（公开记录），生成一次性授权码，返回跳回 AI 的地址 */
export async function approveRequest(
  db: Db,
  actor: Actor,
  input: { requestId: string; expiresInDays: number; limits?: { perOrderUsd?: string | undefined; totalUsd?: string | undefined } | undefined },
) {
  if (actor.kind !== "buyer") throw new ApiError(403, "FORBIDDEN", "only the buyer can approve");
  const r = await pending(db, input.requestId);
  const mandate = await mandateCommands(domainKernel).issue(db, actor, {
    agentName: r.clientName,
    oauthClientId: r.clientId,
    scopes: r.scopes,
    expiresInDays: input.expiresInDays,
    limits: input.limits,
  });
  const code = random();
  const { rows } = await db.query(
    "UPDATE oauth_requests SET code_hash = $2, mandate_id = $3, expires_at = $4 WHERE id = $1 AND code_hash IS NULL AND consumed_at IS NULL RETURNING id",
    [r.id, await hash(code), mandate.mandateId, new Date(Date.now() + CODE_TTL_S * 1000).toISOString()],
  );
  if (!rows.length) throw new ApiError(409, "INVALID_STATE", "this sign-in request was already answered");
  return { redirectUrl: withParams(r.redirectUri, { code, state: r.state ?? undefined, iss: undefined }), mandateId: mandate.mandateId };
}

export async function denyRequest(db: Db, actor: Actor, input: { requestId: string }) {
  if (actor.kind !== "buyer") throw new ApiError(403, "FORBIDDEN", "only the buyer can answer");
  const r = await pending(db, input.requestId);
  await db.query("UPDATE oauth_requests SET consumed_at = now() WHERE id = $1", [r.id]);
  return { redirectUrl: withParams(r.redirectUri, { error: "access_denied", error_description: "the buyer declined", state: r.state ?? undefined }) };
}

async function issueTokens(db: Db, mandateId: string, clientId: string, mandateExpiresAt: string, scopes: string[]) {
  const access = ACCESS_PREFIX + random();
  const refresh = REFRESH_PREFIX + random();
  const now = Date.now();
  const mandateEnd = new Date(mandateExpiresAt).getTime();
  const accessEnd = Math.min(now + ACCESS_TTL_S * 1000, mandateEnd);
  await db.query(
    `INSERT INTO oauth_tokens (token_hash, kind, mandate_id, client_id, expires_at) VALUES ($1, 'access', $3, $4, $5), ($2, 'refresh', $3, $4, $6)`,
    [await hash(access), await hash(refresh), mandateId, clientId, new Date(accessEnd).toISOString(), new Date(mandateEnd).toISOString()],
  );
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: Math.max(1, Math.floor((accessEnd - now) / 1000)),
    refresh_token: refresh,
    scope: scopes.join(" "),
  };
}

async function activeMandate(db: Db, mandateId: string) {
  const m = await getMandate(db, mandateId);
  if (!m || m.revokedAt || new Date(m.expiresAt).getTime() <= Date.now()) throw new OAuthError("invalid_grant", "the buyer revoked this authorization or it expired");
  return m;
}

/** POST /oauth/token：授权码（校验 PKCE）或刷新令牌（每次轮换） */
export async function exchangeToken(db: Db, p: Record<string, string>) {
  const clientId = p.client_id ?? "";
  if (p.grant_type === "authorization_code") {
    const { rows } = await db.query<Record<string, unknown>>("SELECT * FROM oauth_requests WHERE code_hash = $1", [await hash(p.code ?? "")]);
    const r = rows[0];
    if (!r || r.consumed_at || new Date(r.expires_at as string).getTime() < Date.now()) throw new OAuthError("invalid_grant", "the code is invalid, expired or already used");
    if (r.client_id !== clientId) throw new OAuthError("invalid_grant", "the code was issued to another client");
    if (p.redirect_uri !== undefined && p.redirect_uri !== r.redirect_uri) throw new OAuthError("invalid_grant", "redirect_uri does not match");
    const verifier = p.code_verifier ?? "";
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new OAuthError("invalid_grant", "code_verifier is missing or malformed");
    const challenge = toBase64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    if (challenge !== r.code_challenge) throw new OAuthError("invalid_grant", "PKCE verification failed");
    // 授权码只能用一次：并发换取时只有一个能把 consumed_at 从空改成有值
    const used = await db.query("UPDATE oauth_requests SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL RETURNING id", [r.id]);
    if (!used.rows.length) throw new OAuthError("invalid_grant", "the code was already used");
    const m = await activeMandate(db, String(r.mandate_id));
    return issueTokens(db, m.mandateId, clientId, m.expiresAt, m.scopes);
  }
  if (p.grant_type === "refresh_token") {
    const h = await hash(p.refresh_token ?? "");
    const { rows } = await db.query<Record<string, unknown>>("UPDATE oauth_tokens SET revoked_at = now() WHERE token_hash = $1 AND kind = 'refresh' AND revoked_at IS NULL RETURNING *", [h]);
    const t = rows[0];
    if (!t || new Date(t.expires_at as string).getTime() < Date.now()) throw new OAuthError("invalid_grant", "the refresh token is invalid or expired");
    if (t.client_id !== clientId) throw new OAuthError("invalid_grant", "the refresh token was issued to another client");
    const m = await activeMandate(db, String(t.mandate_id));
    return issueTokens(db, m.mandateId, clientId, m.expiresAt, m.scopes);
  }
  throw new OAuthError("unsupported_grant_type", "use authorization_code or refresh_token");
}

export const isOAuthAccessToken = (token: string) => token.startsWith(ACCESS_PREFIX);

/** Bearer 访问令牌 → 替买家办事的 AI；凭证撤销或到期立即失效 */
export async function authenticateOAuth(db: Db, token: string, now = Date.now()): Promise<{ actor: Actor; scopes: string[] }> {
  const { rows } = await db.query<Record<string, unknown>>("SELECT * FROM oauth_tokens WHERE token_hash = $1 AND kind = 'access'", [await hash(token)]);
  const t = rows[0];
  if (!t || t.revoked_at || new Date(t.expires_at as string).getTime() <= now) throw new ApiError(401, "INVALID_TOKEN", "the access token is invalid or expired");
  const m = await getMandate(db, String(t.mandate_id));
  if (!m) throw new ApiError(401, "INVALID_TOKEN", "unknown authorization");
  if (m.revokedAt) throw new ApiError(401, "MANDATE_REVOKED", "the buyer revoked this authorization");
  if (new Date(m.expiresAt).getTime() <= now) throw new ApiError(401, "MANDATE_EXPIRED", "this authorization expired");
  return { actor: { kind: "agent", id: m.agentId, mandateId: m.mandateId, onBehalfOf: m.principal }, scopes: m.scopes };
}

/**
 * 定时清理（B46）：过期一天以上的授权请求、过期 30 天以上的令牌，
 * 以及注册超过 30 天、从没换到过授权也没有有效令牌的客户端（动态注册不需要凭据，可能被刷出很多）。
 */
export async function cleanupOAuth(db: Db) {
  const requests = await db.query("DELETE FROM oauth_requests WHERE expires_at < now() - interval '1 day' RETURNING id");
  const tokens = await db.query("DELETE FROM oauth_tokens WHERE expires_at < now() - interval '30 days' RETURNING token_hash");
  const clients = await db.query(
    `DELETE FROM oauth_clients c
      WHERE c.created_at < now() - interval '30 days'
        AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = c.client_id)
        AND NOT EXISTS (SELECT 1 FROM oauth_requests r WHERE r.client_id = c.client_id)
        AND NOT EXISTS (SELECT 1 FROM mandates_view m WHERE m.oauth_client_id = c.client_id)
      RETURNING client_id`,
  );
  return { requests: requests.rows.length, tokens: tokens.rows.length, clients: clients.rows.length };
}
