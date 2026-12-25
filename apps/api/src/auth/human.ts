import type { Actor, Db } from "@maollar/core";
import { sha256Hex, toBase64url } from "@maollar/shared";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { buyerCommands, domainKernel } from "@maollar/domain";
import { ApiError } from "../protocol/registry.js";
import type { AuthConfig, Mailer } from "./config.js";
import { verifyIdToken, type OidcProvider } from "./oidc.js";
import { antiPhishingFor, antiPhishingLine } from "./security.js";

/**
 * 人的登录：邮箱验证码 → 会话；登录后可注册通行密钥，之后用通行密钥直接登录。
 * 一个邮箱可能对应多个身份（例如既是商家又是管理员），登录时选择。
 */

const CODE_TTL_MS = 10 * 60_000;
const CODE_MAX_ATTEMPTS = 5;
const CODE_MIN_INTERVAL_MS = 60_000;
const CODES_PER_HOUR = 5;
const CHALLENGE_TTL_MS = 5 * 60_000;

export type AccountChoice = { accountId: string; kind: string; principalId: string };

const normalizeEmail = (email: string) => email.trim().toLowerCase();
const randomToken = () => toBase64url(crypto.getRandomValues(new Uint8Array(32)));

function randomCode(): string {
  // 拒绝采样，避免取模偏差
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0]! < 4_294_000_000) return String(buf[0]! % 1_000_000).padStart(6, "0");
  }
}

function constantTimeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const codeHash = (cfg: AuthConfig, email: string, code: string) => sha256Hex(`${cfg.pepper}\n${email}\n${code}`);

export async function accountsFor(db: Db, cfg: AuthConfig, emailRaw: string): Promise<AccountChoice[]> {
  const email = normalizeEmail(emailRaw);
  const { rows } = await db.query<{ id: string; kind: string; principal_id: string }>(
    "SELECT id, kind, principal_id FROM accounts WHERE email = $1 ORDER BY id",
    [email],
  );
  const out = rows.map((r) => ({ accountId: r.id, kind: r.kind, principalId: r.principal_id }));
  const admin = cfg.admins[email];
  if (admin) out.push({ accountId: `admin:${admin}`, kind: "admin", principalId: admin });
  return out;
}

/** 发送验证码。不论邮箱是否有账号都返回同样结果，避免被用来探测账号 */
export async function requestCode(db: Db, cfg: AuthConfig, mailer: Mailer, emailRaw: string, now = new Date(), signup = false) {
  const email = normalizeEmail(emailRaw);
  const { rows } = await db.query<{ created_at: string }>(
    "SELECT created_at FROM auth_codes WHERE email = $1 AND created_at > $2 ORDER BY created_at DESC",
    [email, new Date(now.getTime() - 3600_000).toISOString()],
  );
  if (rows.length >= CODES_PER_HOUR || (rows[0] && now.getTime() - new Date(rows[0].created_at).getTime() < CODE_MIN_INTERVAL_MS)) {
    throw new ApiError(429, "RATE_LIMITED", "please wait before requesting another code");
  }
  const accounts = await accountsFor(db, cfg, email);
  // 没有账号时只在买家注册（signup）时发送，避免被用来探测
  if (accounts.length === 0 && !signup) return { sent: true };
  const code = randomCode();
  await db.query("INSERT INTO auth_codes (id, email, code_hash, expires_at, created_at) VALUES ($1, $2, $3, $4, $5)", [
    randomToken(),
    email,
    await codeHash(cfg, email, code),
    new Date(now.getTime() + CODE_TTL_MS).toISOString(),
    now.toISOString(),
  ]);
  await mailer.send({
    to: email,
    subject: `猫楽商城登录验证码 / MaoMall sign-in code: ${code}`,
    text: `${antiPhishingLine(await antiPhishingFor(db, email))}您的猫楽商城登录验证码是 ${code}，10 分钟内有效。\nYour MaoMall sign-in code is ${code}. It expires in 10 minutes.\n\n如非本人操作，请忽略本邮件。If you did not request it, ignore this e-mail.`,
  });
  return { sent: true };
}

/** 只留下这个入口要的账号种类（买家端只要买家，商家端只要商家，后台只要管理员）；没指定时都算 */
function ofKinds(accounts: AccountChoice[], kinds: readonly string[] | undefined) {
  return kinds?.length ? accounts.filter((a) => kinds.includes(a.kind)) : accounts;
}

function choose(accounts: AccountChoice[], accountId: string | undefined) {
  if (accounts.length === 0) throw new ApiError(401, "INVALID_CREDENTIALS", "invalid e-mail or code");
  if (accountId) {
    const a = accounts.find((x) => x.accountId === accountId);
    if (!a) throw new ApiError(403, "FORBIDDEN", "account not available for this e-mail");
    return a;
  }
  if (accounts.length > 1) throw new ApiError(409, "ACCOUNT_CHOICE_REQUIRED", "choose an account", { accounts });
  return accounts[0]!;
}

export async function createSession(db: Db, cfg: AuthConfig, account: AccountChoice, method: string, now = new Date()) {
  const token = randomToken();
  const expiresAt = new Date(now.getTime() + cfg.sessionDays * 86400_000).toISOString();
  await db.query("INSERT INTO sessions (token_hash, account_id, method, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)", [
    await sha256Hex(token),
    account.accountId,
    method,
    now.toISOString(),
    expiresAt,
  ]);
  return { token, expiresAt, account };
}

export async function verifyCode(
  db: Db,
  cfg: AuthConfig,
  input: { email: string; code: string; accountId?: string | undefined; signup?: boolean | undefined; kinds?: readonly string[] | undefined },
  now = new Date(),
) {
  const email = normalizeEmail(input.email);
  const canSignUp = input.signup === true && (!input.kinds?.length || input.kinds.includes("buyer"));
  // 失败次数必须在事务提交后保留，所以错误在事务外抛出（事务内抛错会把计数一起回滚）
  const result = await db.transaction(async (tx) => {
    const { rows } = await tx.query<{ id: string; code_hash: string; attempts: number }>(
      `SELECT id, code_hash, attempts FROM auth_codes
        WHERE email = $1 AND consumed_at IS NULL AND expires_at > $2 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [email, now.toISOString()],
    );
    const row = rows[0];
    if (!row || row.attempts >= CODE_MAX_ATTEMPTS) return { ok: false as const };
    if (!constantTimeEqual(row.code_hash, await codeHash(cfg, email, input.code.trim()))) {
      await tx.query("UPDATE auth_codes SET attempts = attempts + 1 WHERE id = $1", [row.id]);
      return { ok: false as const };
    }
    // 同一个邮箱可以同时有管理员、商家和买家账号：在买家端登录、而这个邮箱还没有买家账号时，新建一个买家账号
    const accounts = ofKinds(await accountsFor(tx as Db, cfg, email), input.kinds);
    if (accounts.length === 0 && canSignUp) {
      await tx.query("UPDATE auth_codes SET consumed_at = $2 WHERE id = $1", [row.id, now.toISOString()]);
      return { ok: true as const, signup: true as const };
    }
    const account = choose(accounts, input.accountId);
    await tx.query("UPDATE auth_codes SET consumed_at = $2 WHERE id = $1", [row.id, now.toISOString()]);
    return { ok: true as const, session: await createSession(tx as Db, cfg, account, "email_code", now) };
  });
  if (!result.ok) throw new ApiError(401, "INVALID_CREDENTIALS", "invalid e-mail or code");
  if ("session" in result) return result.session;
  // 首次登录即注册为买家（验证码已核销）
  const { buyerRef } = await buyerCommands(domainKernel).register(db, { email, method: "email_code" });
  return createSession(db, cfg, { accountId: `buyer:${buyerRef}`, kind: "buyer", principalId: buyerRef }, "email_code", now);
}

export type Session = { actor: Actor; email: string | null; accountId: string; tokenHash: string; method?: string | undefined };

export async function resolveSession(db: Db, cfg: AuthConfig, token: string, now = new Date()): Promise<Session> {
  const tokenHash = await sha256Hex(token);
  // 会话和账号邮箱一次查出（每个登录后的请求都要走这里）
  const { rows } = await db.query<{ account_id: string; method: string; expires_at: string; revoked_at: string | null; account_exists: string | null; email: string | null }>(
    "SELECT s.account_id, s.method, s.expires_at, s.revoked_at, a.id AS account_exists, a.email FROM sessions s LEFT JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = $1",
    [tokenHash],
  );
  const s = rows[0];
  if (!s || s.revoked_at || new Date(s.expires_at) <= now) throw new ApiError(401, "INVALID_SESSION", "session expired or revoked");
  const [kind, principalId] = s.account_id.split(/:(.*)/s) as [string, string];
  let email: string | null = null;
  if (kind === "admin") {
    email = Object.entries(cfg.admins).find(([, id]) => id === principalId)?.[0] ?? null;
    if (!email) throw new ApiError(401, "INVALID_SESSION", "admin no longer configured");
  } else {
    if (s.account_exists === null) throw new ApiError(401, "INVALID_SESSION", "account no longer exists");
    email = s.email;
  }
  return { actor: { kind: kind as Actor["kind"], id: principalId }, email, accountId: s.account_id, tokenHash, method: s.method };
}

export async function revokeSession(db: Db, tokenHash: string, now = new Date()) {
  await db.query("UPDATE sessions SET revoked_at = $2 WHERE token_hash = $1 AND revoked_at IS NULL", [tokenHash, now.toISOString()]);
}

// ---------- 通行密钥（WebAuthn） ----------

async function saveChallenge(db: Db, challenge: string, purpose: string, email: string | null, now: Date) {
  await db.query("DELETE FROM webauthn_challenges WHERE expires_at < $1", [now.toISOString()]);
  await db.query("INSERT INTO webauthn_challenges (challenge, purpose, email, expires_at) VALUES ($1, $2, $3, $4)", [
    challenge,
    purpose,
    email,
    new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString(),
  ]);
}

async function takeChallenge(db: Db, challenge: string, purpose: string, now: Date) {
  const { rows } = await db.query<{ email: string | null; expires_at: string }>(
    "DELETE FROM webauthn_challenges WHERE challenge = $1 AND purpose = $2 RETURNING email, expires_at",
    [challenge, purpose],
  );
  const r = rows[0];
  if (!r || new Date(r.expires_at) <= now) throw new ApiError(401, "INVALID_CHALLENGE", "challenge expired or unknown");
  return r;
}

function challengeOf(clientDataJSON: string) {
  const json = JSON.parse(atob(clientDataJSON.replace(/-/g, "+").replace(/_/g, "/"))) as { challenge?: string };
  if (!json.challenge) throw new ApiError(400, "INVALID_INPUT", "clientDataJSON has no challenge");
  return json.challenge;
}

export async function passkeyRegistrationOptions(db: Db, cfg: AuthConfig, session: Session, now = new Date()) {
  if (!session.email) throw new ApiError(400, "INVALID_INPUT", "no e-mail for this account");
  const { rows } = await db.query<{ credential_id: string }>("SELECT credential_id FROM passkeys WHERE email = $1", [session.email]);
  const options = await generateRegistrationOptions({
    rpName: cfg.rpName,
    rpID: cfg.rpId,
    userName: session.email,
    userID: new TextEncoder().encode(await sha256Hex(session.email)).slice(0, 32),
    attestationType: "none",
    excludeCredentials: rows.map((r) => ({ id: r.credential_id })),
    authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
  });
  await saveChallenge(db, options.challenge, "register", session.email, now);
  return options;
}

export async function passkeyRegister(db: Db, cfg: AuthConfig, session: Session, response: RegistrationResponseJSON, now = new Date()) {
  const challenge = challengeOf(response.response.clientDataJSON);
  const stored = await takeChallenge(db, challenge, "register", now);
  if (stored.email !== session.email) throw new ApiError(401, "INVALID_CHALLENGE", "challenge belongs to another user");
  const result = await verifyRegistrationResponse({
    response,
    expectedChallenge: challenge,
    expectedOrigin: cfg.origins,
    expectedRPID: cfg.rpId,
    requireUserVerification: false,
  }).catch((e: Error) => {
    throw new ApiError(401, "INVALID_PASSKEY", e.message);
  });
  if (!result.verified || !result.registrationInfo) throw new ApiError(401, "INVALID_PASSKEY", "registration not verified");
  const c = result.registrationInfo.credential;
  await db.query("INSERT INTO passkeys (credential_id, email, public_key, counter, transports, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)", [
    c.id,
    session.email,
    toBase64url(c.publicKey),
    c.counter,
    JSON.stringify(c.transports ?? []),
    now.toISOString(),
  ]);
  return { credentialId: c.id };
}

export async function passkeyLoginOptions(db: Db, cfg: AuthConfig, now = new Date()) {
  const options = await generateAuthenticationOptions({ rpID: cfg.rpId, userVerification: "preferred" });
  await saveChallenge(db, options.challenge, "login", null, now);
  return options;
}

export async function passkeyLogin(db: Db, cfg: AuthConfig, input: { response: AuthenticationResponseJSON; accountId?: string | undefined }, now = new Date()) {
  const challenge = challengeOf(input.response.response.clientDataJSON);
  await takeChallenge(db, challenge, "login", now);
  const { rows } = await db.query<{ credential_id: string; email: string; public_key: string; counter: number | string; transports: unknown }>(
    "SELECT * FROM passkeys WHERE credential_id = $1",
    [input.response.id],
  );
  const pk = rows[0];
  if (!pk) throw new ApiError(401, "INVALID_PASSKEY", "unknown passkey");
  const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), (ch) => ch.charCodeAt(0));
  const result = await verifyAuthenticationResponse({
    response: input.response,
    expectedChallenge: challenge,
    expectedOrigin: cfg.origins,
    expectedRPID: cfg.rpId,
    credential: {
      id: pk.credential_id,
      publicKey: fromB64url(pk.public_key),
      counter: Number(pk.counter),
      transports: (typeof pk.transports === "string" ? JSON.parse(pk.transports) : pk.transports) as never,
    },
    requireUserVerification: false,
  }).catch((e: Error) => {
    throw new ApiError(401, "INVALID_PASSKEY", e.message);
  });
  if (!result.verified) throw new ApiError(401, "INVALID_PASSKEY", "authentication not verified");
  await db.query("UPDATE passkeys SET counter = $2, last_used_at = $3 WHERE credential_id = $1", [
    pk.credential_id,
    result.authenticationInfo.newCounter,
    now.toISOString(),
  ]);
  const account = choose(await accountsFor(db, cfg, pk.email), input.accountId);
  return createSession(db, cfg, account, "passkey", now);
}

// ---------- Google / Apple 登录 ----------

/** 平台签发一次性 nonce，前端放进提供方的登录请求里，防止盗来的 ID Token 被重放 */
export async function oauthNonce(db: Db, now = new Date()) {
  const nonce = randomToken();
  await saveChallenge(db, nonce, "oauth", null, now);
  return { nonce, expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString() };
}

export async function oauthLogin(
  db: Db,
  cfg: AuthConfig,
  input: { provider: OidcProvider; idToken: string; nonce: string; accountId?: string | undefined; kinds?: readonly string[] | undefined },
  now = new Date(),
) {
  await takeChallenge(db, input.nonce, "oauth", now);
  const who = await verifyIdToken(input.provider, input.idToken, cfg.oidc, input.nonce, now.getTime());

  // 1. 已绑定过的身份
  const { rows } = await db.query<{ account_id: string }>("SELECT account_id FROM identities WHERE provider = $1 AND subject = $2", [
    who.provider,
    who.subject,
  ]);
  if (rows[0]) {
    const [kind, principalId] = rows[0].account_id.split(/:(.*)/s) as [string, string];
    if (!input.kinds?.length || input.kinds.includes(kind)) return createSession(db, cfg, { accountId: rows[0].account_id, kind, principalId }, who.provider, now);
  }
  // 2. 邮箱已验证且已有账号：可以登录这些账号；买家账号顺便绑定此身份
  if (who.email && who.emailVerified) {
    const accounts = ofKinds(await accountsFor(db, cfg, who.email), input.kinds);
    if (accounts.length) {
      const account = choose(accounts, input.accountId);
      if (account.kind === "buyer") await buyerCommands(domainKernel).linkIdentity(db, account.principalId, { provider: who.provider, subject: who.subject });
      return createSession(db, cfg, account, who.provider, now);
    }
  }
  // 3. 新买家（只在要买家账号的入口注册）
  if (input.kinds?.length && !input.kinds.includes("buyer")) throw new ApiError(401, "INVALID_CREDENTIALS", "no account for this sign-in");
  const { buyerRef } = await buyerCommands(domainKernel).register(db, {
    email: who.email && who.emailVerified ? who.email : undefined,
    identity: { provider: who.provider, subject: who.subject },
    method: who.provider,
  });
  return createSession(db, cfg, { accountId: `buyer:${buyerRef}`, kind: "buyer", principalId: buyerRef }, who.provider, now);
}


// ---------- 通行密钥二次确认（敏感操作，例如移除身份验证器） ----------

export async function passkeyCount(db: Db, email: string) {
  const { rows } = await db.query<{ n: string }>("SELECT count(*)::text AS n FROM passkeys WHERE email = $1", [email.toLowerCase()]);
  return Number(rows[0]?.n ?? 0);
}

/** 只允许本人已注册的通行密钥，并且要求设备验证（指纹、面容或设备密码） */
export async function passkeyStepUpOptions(db: Db, cfg: AuthConfig, email: string, purpose: string, now = new Date()) {
  const { rows } = await db.query<{ credential_id: string; transports: unknown }>("SELECT credential_id, transports FROM passkeys WHERE email = $1", [email]);
  if (!rows.length) throw new ApiError(409, "PASSKEY_REQUIRED", "add a passkey to your account first");
  const options = await generateAuthenticationOptions({
    rpID: cfg.rpId,
    userVerification: "required",
    allowCredentials: rows.map((r) => ({
      id: r.credential_id,
      transports: (typeof r.transports === "string" ? JSON.parse(r.transports) : r.transports) as never,
    })),
  });
  await saveChallenge(db, options.challenge, `stepup:${purpose}`, email, now);
  return options;
}

export async function verifyPasskeyStepUp(db: Db, cfg: AuthConfig, email: string, purpose: string, response: AuthenticationResponseJSON, now = new Date()) {
  const challenge = challengeOf(response.response.clientDataJSON);
  const stored = await takeChallenge(db, challenge, `stepup:${purpose}`, now);
  if (stored.email !== email) throw new ApiError(401, "INVALID_PASSKEY", "challenge belongs to another user");
  const { rows } = await db.query<{ credential_id: string; email: string; public_key: string; counter: number | string; transports: unknown }>(
    "SELECT * FROM passkeys WHERE credential_id = $1 AND email = $2",
    [response.id, email],
  );
  const pk = rows[0];
  if (!pk) throw new ApiError(401, "INVALID_PASSKEY", "this passkey is not registered to your account");
  const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), (ch) => ch.charCodeAt(0));
  const result = await verifyAuthenticationResponse({
    response,
    expectedChallenge: challenge,
    expectedOrigin: cfg.origins,
    expectedRPID: cfg.rpId,
    credential: {
      id: pk.credential_id,
      publicKey: fromB64url(pk.public_key),
      counter: Number(pk.counter),
      transports: (typeof pk.transports === "string" ? JSON.parse(pk.transports) : pk.transports) as never,
    },
    requireUserVerification: true,
  }).catch((e: Error) => {
    throw new ApiError(401, "INVALID_PASSKEY", e.message);
  });
  if (!result.verified) throw new ApiError(401, "INVALID_PASSKEY", "passkey not verified");
  await db.query("UPDATE passkeys SET counter = $2, last_used_at = $3 WHERE credential_id = $1", [pk.credential_id, result.authenticationInfo.newCounter, now.toISOString()]);
}
