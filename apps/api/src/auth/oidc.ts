import { sha256Hex } from "@maollar/shared";
import { ApiError } from "../protocol/registry.js";

/**
 * Google / Apple 登录：前端拿到提供方签发的 ID Token（OpenID Connect），后端验证：
 * RS256 签名（提供方公开的 JWKS）、iss、aud（我们的 Client ID）、exp、nonce（平台签发、一次性，防重放）。
 * Apple 的 nonce 既可能是原值也可能是其 SHA-256，两种都接受。
 */
export type OidcProvider = "google" | "apple";

const PROVIDERS: Record<OidcProvider, { issuers: string[]; jwks: string }> = {
  google: { issuers: ["https://accounts.google.com", "accounts.google.com"], jwks: "https://www.googleapis.com/oauth2/v3/certs" },
  apple: { issuers: ["https://appleid.apple.com"], jwks: "https://appleid.apple.com/auth/keys" },
};

export type OidcConfig = { google: string[]; apple: string[]; fetch?: typeof fetch };

type Jwk = JsonWebKey & { kid?: string };
const jwksCache = new Map<string, { keys: Jwk[]; at: number }>();

const b64urlJson = (s: string) => JSON.parse(new TextDecoder().decode(b64url(s))) as Record<string, unknown>;
function b64url(s: string) {
  const b = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  return Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
}

async function keysFor(provider: OidcProvider, http: typeof fetch, refresh = false): Promise<Jwk[]> {
  const url = PROVIDERS[provider].jwks;
  const hit = jwksCache.get(url);
  if (!refresh && hit && Date.now() - hit.at < 3600_000) return hit.keys;
  const res = await http(url);
  if (!res.ok) throw new ApiError(503, "IDENTITY_PROVIDER_UNAVAILABLE", `${provider} keys unavailable`);
  const keys = ((await res.json()) as { keys: Jwk[] }).keys;
  jwksCache.set(url, { keys, at: Date.now() });
  return keys;
}

export type VerifiedIdentity = { provider: OidcProvider; subject: string; email: string | null; emailVerified: boolean };

export async function verifyIdToken(provider: OidcProvider, token: string, cfg: OidcConfig, nonce: string, now = Date.now()): Promise<VerifiedIdentity> {
  const fail = (m: string): never => {
    throw new ApiError(401, "INVALID_ID_TOKEN", m);
  };
  const audiences = cfg[provider];
  if (!audiences.length) throw new ApiError(503, "PROVIDER_NOT_CONFIGURED", `${provider} sign-in is not configured`);
  const parts = token.split(".");
  if (parts.length !== 3) fail("malformed token");
  const [h, p, s] = parts as [string, string, string];
  let header: Record<string, unknown>, claims: Record<string, unknown>;
  try {
    header = b64urlJson(h);
    claims = b64urlJson(p);
  } catch {
    return fail("malformed token");
  }
  if (header.alg !== "RS256") fail("unsupported algorithm");

  const http = cfg.fetch ?? fetch;
  let jwk = (await keysFor(provider, http)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await keysFor(provider, http, true)).find((k) => k.kid === header.kid); // 提供方轮换了密钥
  if (!jwk) fail("unknown signing key");
  const key = await crypto.subtle.importKey("jwk", { kty: jwk!.kty, n: jwk!.n, e: jwk!.e } as JsonWebKey, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(s) as BufferSource, new TextEncoder().encode(`${h}.${p}`));
  if (!ok) fail("bad signature");

  if (!PROVIDERS[provider].issuers.includes(String(claims.iss))) fail("wrong issuer");
  const aud = Array.isArray(claims.aud) ? claims.aud.map(String) : [String(claims.aud)];
  if (!aud.some((a) => audiences.includes(a))) fail("wrong audience");
  const nowS = Math.floor(now / 1000);
  if (typeof claims.exp !== "number" || claims.exp < nowS - 60) fail("token expired");
  if (typeof claims.iat === "number" && claims.iat > nowS + 300) fail("token issued in the future");
  if (claims.nonce !== nonce && claims.nonce !== (await sha256Hex(nonce))) fail("nonce mismatch");
  if (typeof claims.sub !== "string" || !claims.sub) fail("no subject");

  const email = typeof claims.email === "string" ? claims.email.toLowerCase() : null;
  const emailVerified = claims.email_verified === true || claims.email_verified === "true";
  return { provider, subject: claims.sub as string, email, emailVerified };
}
