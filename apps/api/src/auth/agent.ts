import type { Actor, Db } from "@maollar/core";
import { getMandate } from "@maollar/domain";
import { contentDigest, fromBase64, parseSignatureInput, signatureBase } from "@maollar/shared";
import { ApiError } from "../protocol/registry.js";

/**
 * AI 调用认证：验证 RFC 9421 签名 → 找到授权凭证 → 得到"哪个 AI、替谁、有哪些权限"。
 * 要求：签名覆盖 @method、@target-uri；有请求体时还必须覆盖 content-digest 且摘要匹配；
 * created 与服务器时间相差不超过 5 分钟。重放窗口内的重复请求由写操作的幂等键吸收。
 */
const MAX_SKEW_S = 300;

const fromB64url = (s: string) => fromBase64(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));

export async function authenticateAgent(db: Db, req: Request, now = Date.now()): Promise<{ actor: Actor; scopes: string[] }> {
  const fail = (message: string): never => {
    throw new ApiError(401, "INVALID_SIGNATURE", message);
  };
  const input = parseSignatureInput(req.headers.get("signature-input") ?? "") ?? fail("malformed Signature-Input");
  const sigHeader = req.headers.get("signature") ?? "";
  const m = new RegExp(`(?:^|,)\\s*${input.label}=:([A-Za-z0-9+/=]+):`).exec(sigHeader) ?? fail("missing Signature");
  const { params } = input;

  for (const c of ["@method", "@target-uri"]) if (!params.components.includes(c)) fail(`signature must cover ${c}`);
  const body = new Uint8Array(await req.clone().arrayBuffer());
  if (body.length > 0) {
    if (!params.components.includes("content-digest")) fail("signature must cover content-digest");
    if (req.headers.get("content-digest") !== (await contentDigest(body))) fail("content-digest does not match the body");
  }
  const nowS = Math.floor(now / 1000);
  if (Math.abs(nowS - params.created) > MAX_SKEW_S) fail("signature too old or from the future");
  if (params.expires !== undefined && params.expires < nowS) fail("signature expired");

  const mandate = await getMandate(db, params.keyid);
  if (!mandate) fail("unknown mandate");
  if (mandate!.revokedAt) throw new ApiError(401, "MANDATE_REVOKED", "mandate was revoked");
  if (new Date(mandate!.expiresAt).getTime() <= now) throw new ApiError(401, "MANDATE_EXPIRED", "mandate expired");

  if (!mandate!.agentKey) fail("this mandate is used through OAuth, not request signatures");

  let base: string;
  try {
    base = signatureBase({ method: req.method, url: req.url, headers: req.headers }, params, input.raw);
  } catch (e) {
    return fail((e as Error).message);
  }
  const key = await crypto.subtle.importKey("raw", fromB64url(mandate!.agentKey!) as BufferSource, { name: "Ed25519" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("Ed25519", key, fromBase64(m[1]!) as BufferSource, new TextEncoder().encode(base));
  if (!ok) fail("signature does not verify");

  return {
    actor: { kind: "agent", id: mandate!.agentId, mandateId: mandate!.mandateId, onBehalfOf: mandate!.principal },
    scopes: mandate!.scopes,
  };
}
