import type { Db, Sql } from "@maollar/core";
import { base58Decode, canonicalJson, fromBase64, parseSiwsMessage, sha256Hex, toBase64url, verifyEd25519, type Json } from "@maollar/shared";
import { ApiError } from "../protocol/registry.js";
import type { AuthConfig, Mailer } from "./config.js";

/**
 * 关键操作的双重验证（docs/06 §13.3，参照币安）：身份验证器（TOTP，RFC 6238）+ 绑定到具体操作的邮箱验证码。
 * 另有防钓鱼码、冷静期、冻结链接、兑换入口票据和钱包签名核验。
 * 验证器密钥用 AES-GCM 加密存储；验证码、票据只存哈希。
 */

const STEP_S = 30;
const TOTP_MAX_FAILURES = 5;
const TOTP_LOCK_MS = 15 * 60_000;
const ACTION_CODE_TTL_MS = 10 * 60_000;
const ACTION_CODE_MAX_ATTEMPTS = 5;
const ACTION_CODE_MIN_INTERVAL_MS = 60_000;
const ACTION_CODES_PER_HOUR = 10;
const FREEZE_LINK_TTL_MS = 7 * 86400_000;
const TICKET_TTL_MS = 60_000;
const ENTRY_TTL_MS = 15 * 60_000;
const NONCE_TTL_MS = 10 * 60_000;
export const HOLD_DAYS = 7;

export type SensitiveAction = "totp.enable" | "totp.reset" | "antiPhishing.set" | "address.bind" | "address.change" | "exchange";

const randomToken = (n = 32) => toBase64url(crypto.getRandomValues(new Uint8Array(n)));
const iso = (v: unknown) => new Date(String(v)).toISOString();

function randomCode(): string {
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

// ---------- base32（验证器密钥的通用格式） ----------

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Uint8Array {
  const clean = text.replace(/[\s=]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error("invalid base32");
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

// ---------- TOTP ----------

export async function totpAt(secret: Uint8Array, step: number): Promise<string> {
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setBigUint64(0, BigInt(step));
  const key = await crypto.subtle.importKey("raw", secret as BufferSource, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const off = mac[19]! & 0x0f;
  const bin = ((mac[off]! & 0x7f) << 24) | (mac[off + 1]! << 16) | (mac[off + 2]! << 8) | mac[off + 3]!;
  return String(bin % 1_000_000).padStart(6, "0");
}

/** 返回匹配的时间步（允许前后各一步的时钟误差），不匹配返回 null */
async function matchTotp(secret: Uint8Array, code: string, now: Date, after: number | null): Promise<number | null> {
  const current = Math.floor(now.getTime() / 1000 / STEP_S);
  for (const step of [current, current - 1, current + 1]) {
    if (after !== null && step <= after) continue;
    if (constantTimeEqual(await totpAt(secret, step), code)) return step;
  }
  return null;
}

// ---------- 密钥加密 ----------

async function aesKey(cfg: AuthConfig) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(cfg.pepper), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("maollar"), info: new TextEncoder().encode("totp-secret v1") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function sealSecret(cfg: AuthConfig, secret: Uint8Array) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(cfg), secret as BufferSource));
  return `v1.${toBase64url(iv)}.${toBase64url(ct)}`;
}

async function openSecret(cfg: AuthConfig, sealed: string) {
  const [v, iv, ct] = sealed.split(".");
  if (v !== "v1" || !iv || !ct) throw new Error("unknown secret format");
  const b = (s: string) => fromBase64(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: b(iv) as BufferSource }, await aesKey(cfg), b(ct) as BufferSource));
}

// ---------- 账户安全状态 ----------

type SecurityRow = {
  totp_secret: string | null;
  totp_pending: string | null;
  totp_enabled_at: string | null;
  totp_last_step: string | number | null;
  totp_failures: number;
  totp_locked_until: string | null;
  anti_phishing: string | null;
  hold_until: string | null;
  hold_reason: string | null;
  frozen_at: string | null;
};

async function row(db: Sql, buyerRef: string): Promise<SecurityRow | null> {
  const { rows } = await db.query<SecurityRow>("SELECT * FROM buyer_security WHERE buyer_ref = $1", [buyerRef]);
  return rows[0] ?? null;
}

async function upsert(db: Sql, buyerRef: string, set: Record<string, unknown>, now: Date) {
  const cols = Object.keys(set);
  const vals = Object.values(set);
  await db.query(
    `INSERT INTO buyer_security (buyer_ref, updated_at${cols.map((c) => `, ${c}`).join("")}) VALUES ($1, $2${cols.map((_, i) => `, $${i + 3}`).join("")})
     ON CONFLICT (buyer_ref) DO UPDATE SET updated_at = $2${cols.map((c, i) => `, ${c} = $${i + 3}`).join("")}`,
    [buyerRef, now.toISOString(), ...vals],
  );
}

export async function securityStatus(db: Sql, buyerRef: string, now = new Date()) {
  const r = await row(db, buyerRef);
  const hold = r?.hold_until && new Date(r.hold_until) > now ? { until: iso(r.hold_until), reason: r.hold_reason ?? "" } : null;
  return {
    totpEnabled: Boolean(r?.totp_secret),
    antiPhishing: r?.anti_phishing ?? null,
    hold,
    frozen: Boolean(r?.frozen_at),
    resetReview: await latestResetReview(db, buyerRef).then((x) => (x ? { status: x.status, requestedAt: x.requestedAt, decidedAt: x.decidedAt } : null)),
  };
}

/** 防钓鱼码：按邮箱找买家；没有设置时为 null */
export async function antiPhishingFor(db: Sql, email: string): Promise<string | null> {
  const { rows } = await db.query<{ anti_phishing: string | null }>(
    `SELECT s.anti_phishing FROM accounts a JOIN buyer_security s ON s.buyer_ref = a.principal_id
      WHERE a.email = $1 AND a.kind = 'buyer' AND s.anti_phishing IS NOT NULL LIMIT 1`,
    [email.trim().toLowerCase()],
  );
  return rows[0]?.anti_phishing ?? null;
}

/** 邮件开头的防钓鱼码 */
export function antiPhishingLine(code: string | null) {
  return code ? `Anti-phishing code / 防钓鱼码: ${code}\n\n` : "";
}

const RULE_LINE =
  "MaoMall will never ask you to sign a transaction, approve a token, or enter your recovery phrase.\n猫楽商城不会让你签交易、授权代币或输入助记词。";

// ---------- 身份验证器 ----------

export async function totpSetup(db: Db, cfg: AuthConfig, buyerRef: string, label: string, now = new Date()) {
  const r = await row(db, buyerRef);
  if (r?.totp_secret) throw new ApiError(409, "TOTP_ALREADY_ENABLED", "an authenticator is already set up; reset it first");
  const secret = crypto.getRandomValues(new Uint8Array(20));
  await upsert(db, buyerRef, { totp_pending: await sealSecret(cfg, secret) }, now);
  const b32 = base32Encode(secret);
  const issuer = "MaoMall";
  return {
    secret: b32,
    otpauthUri: `otpauth://totp/${encodeURIComponent(`${issuer}:${label}`)}?secret=${b32}&issuer=${issuer}&algorithm=SHA1&digits=6&period=${STEP_S}`,
  };
}

/** 核对验证器的码；失败计数在事务外保留（与登录验证码同样处理） */
async function checkTotp(db: Db, cfg: AuthConfig, buyerRef: string, code: string, now: Date, which: "secret" | "pending") {
  const result = await db.transaction(async (tx) => {
    const { rows } = await tx.query<SecurityRow>("SELECT * FROM buyer_security WHERE buyer_ref = $1 FOR UPDATE", [buyerRef]);
    const r = rows[0];
    const sealed = which === "secret" ? r?.totp_secret : r?.totp_pending;
    if (!r || !sealed) return { ok: false as const, code: "TOTP_NOT_ENABLED" };
    if (r.totp_locked_until && new Date(r.totp_locked_until) > now) return { ok: false as const, code: "TOTP_LOCKED", until: iso(r.totp_locked_until) };
    const last = r.totp_last_step === null ? null : Number(r.totp_last_step);
    const step = /^\d{6}$/.test(code.trim()) ? await matchTotp(await openSecret(cfg, sealed), code.trim(), now, last) : null;
    if (step === null) {
      const failures = r.totp_failures + 1;
      await tx.query("UPDATE buyer_security SET totp_failures = $2, totp_locked_until = $3 WHERE buyer_ref = $1", [
        buyerRef,
        failures >= TOTP_MAX_FAILURES ? 0 : failures,
        failures >= TOTP_MAX_FAILURES ? new Date(now.getTime() + TOTP_LOCK_MS).toISOString() : r.totp_locked_until,
      ]);
      return { ok: false as const, code: "INVALID_TOTP" };
    }
    return { ok: true as const, step };
  });
  if (!result.ok) {
    if (result.code === "TOTP_NOT_ENABLED") throw new ApiError(409, "TOTP_NOT_ENABLED", "set up an authenticator first");
    if (result.code === "TOTP_LOCKED") throw new ApiError(429, "TOTP_LOCKED", "too many wrong codes; try again later", { until: result.until });
    throw new ApiError(401, "INVALID_TOTP", "the authenticator code is wrong or already used");
  }
  return result.step;
}

async function markTotpUsed(db: Sql, buyerRef: string, step: number) {
  await db.query("UPDATE buyer_security SET totp_last_step = $2, totp_failures = 0 WHERE buyer_ref = $1", [buyerRef, step]);
}

// ---------- 绑定到操作的邮箱验证码 ----------

const digestOf = (action: SensitiveAction, params: { [k: string]: Json }) => sha256Hex(canonicalJson({ action, params }));
const codeHash = (cfg: AuthConfig, buyerRef: string, code: string) => sha256Hex(`${cfg.pepper}\naction\n${buyerRef}\n${code}`);

/** 邮件里写明的操作内容 */
function describe(action: SensitiveAction, p: { [k: string]: Json }): { en: string; zh: string } {
  const tail = (a: unknown) => (typeof a === "string" ? `…${a.slice(-4)}` : "");
  const amount = String(p.amount ?? "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  switch (action) {
    case "totp.enable":
      return { en: "Turn on the authenticator for your account", zh: "为账户开通身份验证器" };
    case "totp.reset":
      return {
        en: `Remove the authenticator (with your passkey, or by asking support to review). Exchange will be unavailable for ${HOLD_DAYS} days afterwards`,
        zh: `移除身份验证器（用通行密钥确认，或提交人工审核），之后 ${HOLD_DAYS} 天内不能兑换`,
      };
    case "antiPhishing.set":
      return { en: "Change the anti-phishing code shown in our e-mails", zh: "修改邮件中的防钓鱼码" };
    case "address.bind":
      return { en: `Bind the payout address ending ${tail(p.address)}`, zh: `绑定收币地址（尾号 ${tail(p.address)}）` };
    case "address.change":
      return {
        en: `Change the payout address to the one ending ${tail(p.address)}. It takes effect after ${HOLD_DAYS} days`,
        zh: `把收币地址改为尾号 ${tail(p.address)} 的地址，${HOLD_DAYS} 天后生效`,
      };
    case "exchange":
      return {
        en: `Exchange ${amount} Maocoin for MAO, sent to your payout address ending ${tail(p.address)}`,
        zh: `兑换 ${amount} Maocoin 为 MAO，发往你尾号 ${tail(p.address)} 的收币地址`,
      };
  }
}

export async function sendActionCode(
  db: Db,
  cfg: AuthConfig,
  mailer: Mailer,
  input: { buyerRef: string; email: string; action: SensitiveAction; params: { [k: string]: Json } },
  now = new Date(),
) {
  const { rows } = await db.query<{ created_at: string; action: string }>(
    "SELECT created_at, action FROM action_codes WHERE buyer_ref = $1 AND action <> 'freeze' AND created_at > $2 ORDER BY created_at DESC",
    [input.buyerRef, new Date(now.getTime() - 3600_000).toISOString()],
  );
  const recent = rows.find((r) => r.action === input.action);
  if (rows.length >= ACTION_CODES_PER_HOUR || (recent && now.getTime() - new Date(recent.created_at).getTime() < ACTION_CODE_MIN_INTERVAL_MS)) {
    throw new ApiError(429, "RATE_LIMITED", "please wait before requesting another code");
  }
  const code = randomCode();
  await db.query(
    "INSERT INTO action_codes (id, buyer_ref, action, digest, code_hash, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [randomToken(16), input.buyerRef, input.action, await digestOf(input.action, input.params), await codeHash(cfg, input.buyerRef, code), now.toISOString(), new Date(now.getTime() + ACTION_CODE_TTL_MS).toISOString()],
  );
  const d = describe(input.action, input.params);
  const anti = (await row(db, input.buyerRef))?.anti_phishing ?? null;
  await mailer.send({
    to: input.email,
    subject: `MaoMall verification code / 猫楽商城验证码: ${code}`,
    text:
      antiPhishingLine(anti) +
      `You asked to: ${d.en}.\nYour code is ${code}. It is valid for this request only and expires in 10 minutes.\n\n` +
      `你正在进行的操作：${d.zh}。\n验证码 ${code}，只对这一次操作有效，10 分钟内有效。\n\n` +
      `If this was not you, do not share the code, and change your e-mail password.\n如非本人操作，请勿告诉任何人，并修改邮箱密码。\n\n${RULE_LINE}`,
  });
  return { sent: true, expiresAt: new Date(now.getTime() + ACTION_CODE_TTL_MS).toISOString() };
}

async function checkActionCode(db: Db, cfg: AuthConfig, buyerRef: string, action: SensitiveAction, params: { [k: string]: Json }, code: string, now: Date) {
  const digest = await digestOf(action, params);
  const result = await db.transaction(async (tx) => {
    const { rows } = await tx.query<{ id: string; digest: string; code_hash: string; attempts: number }>(
      `SELECT id, digest, code_hash, attempts FROM action_codes
        WHERE buyer_ref = $1 AND action = $2 AND consumed_at IS NULL AND expires_at > $3 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [buyerRef, action, now.toISOString()],
    );
    const r = rows[0];
    if (!r || r.attempts >= ACTION_CODE_MAX_ATTEMPTS) return null;
    const ok = constantTimeEqual(r.code_hash, await codeHash(cfg, buyerRef, code.trim())) && r.digest === digest;
    if (!ok) {
      await tx.query("UPDATE action_codes SET attempts = attempts + 1 WHERE id = $1", [r.id]);
      return null;
    }
    return r.id;
  });
  if (!result) throw new ApiError(401, "INVALID_EMAIL_CODE", "the e-mail code is wrong, expired, or was sent for a different request");
  return result;
}

const consumeActionCode = (db: Sql, id: string, now: Date) => db.query("UPDATE action_codes SET consumed_at = $2 WHERE id = $1", [id, now.toISOString()]);

/** 只核对身份验证器（例如开通验证器后再添加通行密钥） */
export async function requireTotp(db: Db, cfg: AuthConfig, buyerRef: string, totpCode: string, now = new Date()) {
  await markTotpUsed(db, buyerRef, await checkTotp(db, cfg, buyerRef, totpCode, now, "secret"));
}

/** 双重验证：先核对两个码，都对了才一起核销 */
export async function requireDual(
  db: Db,
  cfg: AuthConfig,
  buyerRef: string,
  input: { action: SensitiveAction; params: { [k: string]: Json }; totpCode: string; emailCode: string },
  now = new Date(),
) {
  const step = await checkTotp(db, cfg, buyerRef, input.totpCode, now, "secret");
  const codeId = await checkActionCode(db, cfg, buyerRef, input.action, input.params, input.emailCode, now);
  await markTotpUsed(db, buyerRef, step);
  await consumeActionCode(db, codeId, now);
}

export async function totpEnable(db: Db, cfg: AuthConfig, buyerRef: string, input: { totpCode: string; emailCode: string }, now = new Date()) {
  const r = await row(db, buyerRef);
  if (r?.totp_secret) throw new ApiError(409, "TOTP_ALREADY_ENABLED", "an authenticator is already set up");
  const step = await checkTotp(db, cfg, buyerRef, input.totpCode, now, "pending");
  const codeId = await checkActionCode(db, cfg, buyerRef, "totp.enable", {}, input.emailCode, now);
  await db.query(
    "UPDATE buyer_security SET totp_secret = totp_pending, totp_pending = NULL, totp_enabled_at = $2, totp_last_step = $3, totp_failures = 0, updated_at = $2 WHERE buyer_ref = $1",
    [buyerRef, now.toISOString(), step],
  );
  await consumeActionCode(db, codeId, now);
  return { enabled: true };
}

/** 核对并核销一个邮箱验证码（不需要验证器的操作用） */
export async function verifyEmailCode(db: Db, cfg: AuthConfig, buyerRef: string, action: SensitiveAction, params: { [k: string]: Json }, code: string, now = new Date()) {
  await consumeActionCode(db, await checkActionCode(db, cfg, buyerRef, action, params, code, now), now);
}

/**
 * 移除身份验证器（docs/07 A31，负责人 2026-12-03）：
 * - 有通行密钥：邮箱验证码 + 通行密钥确认后由调用方执行；
 * - 没有通行密钥：只能提交人工审核，管理员核实身份后执行。
 * 两种方式执行后都进入冷静期，期间不能兑换。
 */
export async function applyTotpReset(db: Db, buyerRef: string, reason: "totp.reset" | "totp.reset.review", now = new Date()) {
  const until = new Date(now.getTime() + HOLD_DAYS * 86400_000).toISOString();
  await upsert(db, buyerRef, { totp_secret: null, totp_pending: null, totp_enabled_at: null, totp_last_step: null, hold_until: until, hold_reason: reason }, now);
  return { holdUntil: until };
}

export type ResetReview = { id: string; buyerRef: string; status: "pending" | "approved" | "rejected"; requestedAt: string; decidedAt: string | null; note: string | null };
const toReview = (r: Record<string, unknown>): ResetReview => ({
  id: String(r.id),
  buyerRef: String(r.buyer_ref),
  status: r.status as ResetReview["status"],
  requestedAt: iso(r.requested_at),
  decidedAt: r.decided_at ? iso(r.decided_at) : null,
  note: (r.note as string | null) ?? null,
});

export async function latestResetReview(db: Sql, buyerRef: string): Promise<ResetReview | null> {
  const { rows } = await db.query<Record<string, unknown>>("SELECT * FROM totp_reset_reviews WHERE buyer_ref = $1 ORDER BY requested_at DESC LIMIT 1", [buyerRef]);
  return rows[0] ? toReview(rows[0]) : null;
}

export async function requestResetReview(db: Db, buyerRef: string, now = new Date()) {
  const last = await latestResetReview(db, buyerRef);
  if (last?.status === "pending") return last;
  const id = `rvw_${randomToken(12).replace(/[-_]/g, "x")}`;
  await db.query("INSERT INTO totp_reset_reviews (id, buyer_ref, status, requested_at) VALUES ($1, $2, 'pending', $3)", [id, buyerRef, now.toISOString()]);
  return (await latestResetReview(db, buyerRef))!;
}

export async function pendingResetReviews(db: Sql) {
  const { rows } = await db.query<Record<string, unknown>>("SELECT * FROM totp_reset_reviews WHERE status = 'pending' ORDER BY requested_at");
  return rows.map(toReview);
}

export async function decideResetReview(db: Db, input: { id: string; decision: "approve" | "reject"; adminId: string; note?: string | undefined }, now = new Date()) {
  const { rows } = await db.query<Record<string, unknown>>(
    `UPDATE totp_reset_reviews SET status = $2, decided_at = $3, decided_by = $4, note = $5 WHERE id = $1 AND status = 'pending' RETURNING *`,
    [input.id, input.decision === "approve" ? "approved" : "rejected", now.toISOString(), input.adminId, input.note ?? null],
  );
  if (!rows[0]) throw new ApiError(409, "INVALID_STATE", "this review was already decided or does not exist");
  const review = toReview(rows[0]);
  const hold = input.decision === "approve" ? await applyTotpReset(db, review.buyerRef, "totp.reset.review", now) : null;
  return { review, holdUntil: hold?.holdUntil ?? null };
}

export async function setAntiPhishing(db: Db, cfg: AuthConfig, buyerRef: string, input: { code: string; totpCode?: string | undefined; emailCode: string }, now = new Date()) {
  const text = input.code.trim();
  if (!/^[\p{L}\p{N} _-]{4,20}$/u.test(text)) throw new ApiError(400, "INVALID_INPUT", "use 4–20 letters or digits");
  const status = await securityStatus(db, buyerRef, now);
  // 开通验证器后修改需要双重验证；开通前只用邮箱验证码
  if (status.totpEnabled) {
    if (!input.totpCode) throw new ApiError(400, "TOTP_REQUIRED", "the authenticator code is required");
    await requireDual(db, cfg, buyerRef, { action: "antiPhishing.set", params: { code: text }, totpCode: input.totpCode, emailCode: input.emailCode }, now);
  } else {
    await consumeActionCode(db, await checkActionCode(db, cfg, buyerRef, "antiPhishing.set", { code: text }, input.emailCode, now), now);
  }
  await upsert(db, buyerRef, { anti_phishing: text }, now);
  return { antiPhishing: text };
}

/** 兑换前的账户检查：冻结、冷静期 */
export async function requireExchangeAllowed(db: Sql, buyerRef: string, now = new Date()) {
  const s = await securityStatus(db, buyerRef, now);
  if (s.frozen) throw new ApiError(423, "ACCOUNT_FROZEN", "exchange is frozen for this account; contact support to unfreeze");
  if (s.hold) throw new ApiError(423, "EXCHANGE_ON_HOLD", "exchange is unavailable during the waiting period", s.hold);
  if (!s.totpEnabled) throw new ApiError(409, "TOTP_NOT_ENABLED", "set up an authenticator first");
}

// ---------- 通知与冻结链接 ----------

export async function notify(
  db: Db,
  cfg: AuthConfig,
  mailer: Mailer,
  input: { buyerRef: string; email: string; what: { en: string; zh: string }; freezeBaseUrl: string },
  now = new Date(),
) {
  const token = randomToken();
  await db.query(
    "INSERT INTO action_codes (id, buyer_ref, action, digest, code_hash, created_at, expires_at) VALUES ($1, $2, 'freeze', '', $3, $4, $5)",
    [randomToken(16), input.buyerRef, await sha256Hex(token), now.toISOString(), new Date(now.getTime() + FREEZE_LINK_TTL_MS).toISOString()],
  );
  const anti = (await row(db, input.buyerRef))?.anti_phishing ?? null;
  const link = `${input.freezeBaseUrl}?t=${token}`;
  await mailer.send({
    to: input.email,
    subject: "MaoMall security notice / 猫楽商城安全提醒",
    text:
      antiPhishingLine(anti) +
      `${input.what.en}.\nIf this was not you, freeze exchange for your account now: ${link}\n\n` +
      `${input.what.zh}。\n如非本人操作，请立即冻结账户的兑换：${link}\n\n${RULE_LINE}`,
  });
}

/** 邮件里的冻结链接：冻结兑换、撤销待生效的地址更换；解冻需要联系平台 */
export async function freezeByToken(db: Db, token: string, now = new Date()): Promise<string> {
  const { rows } = await db.query<{ id: string; buyer_ref: string }>(
    "SELECT id, buyer_ref FROM action_codes WHERE action = 'freeze' AND code_hash = $1 AND expires_at > $2",
    [await sha256Hex(token), now.toISOString()],
  );
  const r = rows[0];
  if (!r) throw new ApiError(404, "INVALID_LINK", "this link is invalid or expired; sign in and contact support");
  await upsert(db, r.buyer_ref, { frozen_at: now.toISOString() }, now);
  return r.buyer_ref;
}

export async function unfreeze(db: Sql, buyerRef: string, now = new Date()) {
  await db.query("UPDATE buyer_security SET frozen_at = NULL, updated_at = $2 WHERE buyer_ref = $1", [buyerRef, now.toISOString()]);
}

// ---------- 兑换入口 ----------

export async function issueTicket(db: Sql, buyerRef: string, now = new Date()) {
  const ticket = randomToken();
  await db.query("DELETE FROM exchange_entries WHERE expires_at < $1", [now.toISOString()]);
  await db.query("INSERT INTO exchange_entries (token_hash, buyer_ref, kind, created_at, expires_at) VALUES ($1, $2, 'ticket', $3, $4)", [
    await sha256Hex(ticket),
    buyerRef,
    now.toISOString(),
    new Date(now.getTime() + TICKET_TTL_MS).toISOString(),
  ]);
  return { ticket, expiresAt: new Date(now.getTime() + TICKET_TTL_MS).toISOString() };
}

/** 票据只能用一次，必须由同一个买家会话使用；换成 15 分钟有效的入口令牌 */
export async function enterWithTicket(db: Db, buyerRef: string, ticket: string, now = new Date()) {
  const { rows } = await db.query<{ buyer_ref: string }>(
    `UPDATE exchange_entries SET consumed_at = $3 WHERE token_hash = $1 AND kind = 'ticket' AND consumed_at IS NULL AND expires_at > $2 RETURNING buyer_ref`,
    [await sha256Hex(ticket), now.toISOString(), now.toISOString()],
  );
  if (!rows[0] || rows[0].buyer_ref !== buyerRef) throw new ApiError(403, "ENTRY_REQUIRED", "open the exchange from your MaoMall account");
  const entry = randomToken();
  const expiresAt = new Date(now.getTime() + ENTRY_TTL_MS).toISOString();
  await db.query("INSERT INTO exchange_entries (token_hash, buyer_ref, kind, created_at, expires_at) VALUES ($1, $2, 'entry', $3, $4)", [
    await sha256Hex(entry),
    buyerRef,
    now.toISOString(),
    expiresAt,
  ]);
  return { entry, expiresAt };
}

export async function requireEntry(db: Sql, buyerRef: string, entry: string, now = new Date()) {
  const { rows } = await db.query<{ buyer_ref: string }>(
    "SELECT buyer_ref FROM exchange_entries WHERE token_hash = $1 AND kind = 'entry' AND expires_at > $2",
    [await sha256Hex(entry), now.toISOString()],
  );
  if (!rows[0] || rows[0].buyer_ref !== buyerRef) throw new ApiError(403, "ENTRY_REQUIRED", "open the exchange from your MaoMall account");
}

// ---------- 钱包签名（Sign-In With Solana） ----------

export async function walletChallenge(db: Sql, buyerRef: string, input: { address: string; origin: string }, cfg: AuthConfig, now = new Date()) {
  if (!cfg.origins.includes(input.origin)) throw new ApiError(400, "INVALID_INPUT", "unknown origin");
  const nonce = randomToken(12).replace(/[-_]/g, "x");
  await db.query("DELETE FROM wallet_nonces WHERE expires_at < $1", [now.toISOString()]);
  await db.query("INSERT INTO wallet_nonces (nonce, buyer_ref, expires_at) VALUES ($1, $2, $3)", [nonce, buyerRef, new Date(now.getTime() + NONCE_TTL_MS).toISOString()]);
  return {
    domain: new URL(input.origin).host,
    address: input.address,
    statement: "Receive MAO from MaoMall at this address. Signing this text cannot move any of your assets.",
    uri: input.origin,
    version: "1",
    nonce,
    issuedAt: now.toISOString(),
    expirationTime: new Date(now.getTime() + NONCE_TTL_MS).toISOString(),
  };
}

/** 核对钱包签过的文字：域名是商城的、地址一致、随机数未用过、签名有效 */
export async function verifyWalletProof(
  db: Sql,
  cfg: AuthConfig,
  buyerRef: string,
  input: { address: string; signedMessage: string; signature: string },
  now = new Date(),
) {
  const bad = (why: string): never => {
    throw new ApiError(401, "INVALID_WALLET_PROOF", why);
  };
  const messageBytes = fromBase64(input.signedMessage);
  const fields = parseSiwsMessage(new TextDecoder().decode(messageBytes)) ?? bad("the signed text is not a sign-in message");
  const hosts = cfg.origins.map((o) => new URL(o).host);
  if (!hosts.includes(fields.domain)) bad("the signed text is for another website");
  if (fields.address !== input.address) bad("the signed text is for another address");
  if (!fields.nonce) bad("the signed text has no nonce");
  if (fields.expirationTime && new Date(fields.expirationTime) <= now) bad("the signed text has expired");
  const { rows } = await db.query<{ buyer_ref: string; expires_at: string }>("DELETE FROM wallet_nonces WHERE nonce = $1 RETURNING buyer_ref, expires_at", [fields.nonce]);
  const n = rows[0];
  if (!n || n.buyer_ref !== buyerRef || new Date(n.expires_at) <= now) bad("the signed text is expired or was already used");
  const ok = await verifyEd25519(base58Decode(input.address), messageBytes, fromBase64(input.signature));
  if (!ok) bad("the signature does not match the address");
}
