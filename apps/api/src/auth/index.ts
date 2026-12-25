import type { Db } from "@maollar/core";
import type { Caller, Services } from "../protocol/registry.js";
import { authenticateAgent } from "./agent.js";
import { resolveSession } from "./human.js";
import { authenticateOAuth, isOAuthAccessToken } from "./oauth.js";

/** 识别调用方：OAuth 访问令牌（AI）、Bearer 会话（人）或 RFC 9421 签名（AI）；都没有则为匿名 */
export async function authenticate(req: Request, db: Db, services: Services): Promise<Caller | null> {
  const auth = req.headers.get("authorization");
  if (auth?.startsWith("Bearer ") && isOAuthAccessToken(auth.slice(7).trim())) {
    const a = await authenticateOAuth(db, auth.slice(7).trim());
    return { actor: a.actor, scopes: a.scopes, session: null };
  }
  if (auth?.startsWith("Bearer ")) {
    const s = await resolveSession(db, services.auth, auth.slice(7).trim());
    return { actor: s.actor, scopes: null, session: { tokenHash: s.tokenHash, email: s.email, accountId: s.accountId, method: s.method } };
  }
  if (req.headers.has("signature-input")) {
    const a = await authenticateAgent(db, req);
    return { actor: a.actor, scopes: a.scopes, session: null };
  }
  return null;
}
