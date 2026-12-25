import { domainKernel, mandateCommands, mandateSpentUsd, partnerCommands } from "@maollar/domain";
import { z } from "zod/v4";
import {
  oauthLogin,
  oauthNonce,
  passkeyLogin,
  passkeyLoginOptions,
  passkeyCount,
  passkeyRegister,
  passkeyRegistrationOptions,
  requestCode,
  revokeSession,
  verifyCode,
} from "../auth/human.js";
import { approveRequest, denyRequest, describeRequest } from "../auth/oauth.js";
import { notify, requireTotp, securityStatus } from "../auth/security.js";
import { ApiError, defineOperation, type OpContext } from "../protocol/registry.js";

/**
 * 身份与授权：人用邮箱验证码或通行密钥登录（Authorization: Bearer <token>）；
 * 人给自己的 AI 签发授权凭证，AI 用对应私钥签名请求（RFC 9421，keyid = mandateId）。
 */

const sessionOut = z.object({
  token: z.string().describe("Send as Authorization: Bearer <token>"),
  expiresAt: z.string(),
  account: z.object({ accountId: z.string(), kind: z.string(), principalId: z.string() }),
});

function session(ctx: OpContext) {
  if (!ctx.session || !ctx.actor) throw new ApiError(401, "UNAUTHENTICATED", "sign in first");
  return { ...ctx.session, actor: ctx.actor };
}

/**
 * 管理员已经有通行密钥时，再添加新的必须先用通行密钥登录：
 * 否则拿到管理员邮箱的人可以用验证码登录后加一把自己的通行密钥，绕过第二步验证（docs/07 B48）
 */
async function adminMayAddPasskey(ctx: OpContext) {
  if (ctx.actor?.kind !== "admin" || ctx.session?.method === "passkey" || !ctx.session?.email) return;
  if ((await passkeyCount(ctx.db(), ctx.session.email)) > 0) {
    throw new ApiError(403, "PASSKEY_REQUIRED", "sign in with your existing passkey to add another one");
  }
}

export const authRequestCode = defineOperation({
  id: "auth.requestCode",
  kind: "command",
  idempotency: "none",
  audience: ["public"],
  summary: { en: "E-mail a six-digit sign-in code.", zh: "发送六位数登录验证码到邮箱。" },
  input: z.object({ email: z.email().max(200), signup: z.boolean().optional().describe("Buyers: true to create an account on first sign-in") }),
  output: z.object({ sent: z.literal(true) }),
  handler: (input, ctx) => requestCode(ctx.db(), ctx.services.auth, ctx.services.mailer, input.email, new Date(), input.signup ?? false) as Promise<{ sent: true }>,
});

export const authVerifyCode = defineOperation({
  id: "auth.verifyCode",
  kind: "command",
  idempotency: "none",
  audience: ["public"],
  summary: {
    en: "Exchange the e-mailed code for a session. If the e-mail has several accounts, pass accountId (the error lists them).",
    zh: "用邮箱验证码换取会话。同一邮箱有多个身份时需指定 accountId（错误信息会列出）。",
  },
  input: z.object({ email: z.email(), code: z.string().regex(/^\d{6}$/), accountId: z.string().max(100).optional(), signup: z.boolean().optional(), kinds: z.array(z.enum(["buyer", "supplier", "partner", "admin"])).max(4).optional() }),
  output: sessionOut,
  handler: (input, ctx) => verifyCode(ctx.db(), ctx.services.auth, input),
});

export const authOauthNonce = defineOperation({
  id: "auth.oauthNonce",
  kind: "command",
  idempotency: "none",
  audience: ["public"],
  summary: { en: "One-time nonce to put into the Google or Apple sign-in request.", zh: "Google / Apple 登录用的一次性 nonce。" },
  input: z.object({}),
  output: z.object({ nonce: z.string(), expiresAt: z.string() }),
  handler: (_input, ctx) => oauthNonce(ctx.db()),
});

export const authOauthLogin = defineOperation({
  id: "auth.oauthLogin",
  kind: "command",
  idempotency: "none",
  audience: ["public"],
  summary: {
    en: "Sign in with Google or Apple using the ID token from the provider. Creates a buyer account on first sign-in.",
    zh: "用 Google 或 Apple 的 ID Token 登录；首次登录自动注册为买家。",
  },
  input: z.object({ provider: z.enum(["google", "apple"]), idToken: z.string().max(8000), nonce: z.string().max(100), accountId: z.string().max(100).optional() , kinds: z.array(z.enum(["buyer", "supplier", "partner", "admin"])).max(4).optional() }),
  output: sessionOut,
  handler: (input, ctx) => oauthLogin(ctx.db(), ctx.services.auth, input),
});

export const authPasskeyRegisterOptions = defineOperation({
  id: "auth.passkeyRegisterOptions",
  kind: "command",
  idempotency: "none",
  audience: ["supplier", "partner", "admin", "buyer"],
  summary: { en: "Options for navigator.credentials.create() to add a passkey.", zh: "注册通行密钥的参数。" },
  input: z.object({}),
  output: z.record(z.string(), z.unknown()),
  async handler(_input, ctx) {
    await adminMayAddPasskey(ctx);
    return (await passkeyRegistrationOptions(ctx.db(), ctx.services.auth, session(ctx))) as never;
  },
});

export const authPasskeyRegister = defineOperation({
  id: "auth.passkeyRegister",
  kind: "command",
  idempotency: "none",
  audience: ["supplier", "partner", "admin", "buyer"],
  summary: { en: "Save the passkey created by the browser.", zh: "保存浏览器生成的通行密钥。" },
  input: z.object({
    response: z.record(z.string(), z.unknown()),
    totpCode: z.string().regex(/^\s*\d{6}\s*$/).optional().describe("Buyers with an authenticator must confirm with its code"),
  }),
  output: z.object({ credentialId: z.string() }),
  async handler(input, ctx) {
    const db = ctx.db();
    // 买家开通了身份验证器：添加通行密钥也要验证器的码。否则拿到邮箱的人可以先加自己的通行密钥，再用它移除验证器（docs/07 A31）
    if (ctx.actor?.kind === "buyer" && (await securityStatus(db, ctx.actor.id)).totpEnabled) {
      if (!input.totpCode) throw new ApiError(400, "TOTP_REQUIRED", "confirm with your authenticator code");
      await requireTotp(db, ctx.services.auth, ctx.actor.id, input.totpCode);
    }
    await adminMayAddPasskey(ctx);
    const r = await passkeyRegister(db, ctx.services.auth, session(ctx), input.response as never);
    // 管理员加了通行密钥：发邮件提醒（不是本人操作就能马上发现）；发不出去不影响保存
    if (ctx.actor?.kind === "admin" && ctx.session?.email) {
      await ctx.services.mailer
        .send({
          to: ctx.session.email,
          subject: "猫楽商城后台：你的管理员账号添加了一把通行密钥",
          text: `管理员 ${ctx.actor.id} 刚刚添加了一把通行密钥（${new Date().toISOString()}）。\n如果不是你本人操作，请立即更换管理员邮箱的密码，并联系其他管理员停用这个账号。`,
        })
        .catch(() => undefined);
    }
    if (ctx.actor?.kind === "buyer" && ctx.session?.email) {
      await notify(db, ctx.services.auth, ctx.services.mailer, {
        buyerRef: ctx.actor.id,
        email: ctx.session.email,
        freezeBaseUrl: ctx.services.exchange.freezeUrl,
        what: { en: "A passkey was added to your MaoMall account", zh: "你的猫楽商城账户添加了一把通行密钥" },
      });
    }
    return r;
  },
});

export const authPasskeyLoginOptions = defineOperation({
  id: "auth.passkeyLoginOptions",
  kind: "command",
  idempotency: "none",
  audience: ["public"],
  summary: { en: "Options for navigator.credentials.get() to sign in with a passkey.", zh: "通行密钥登录的参数。" },
  input: z.object({}),
  output: z.record(z.string(), z.unknown()),
  handler: async (_input, ctx) => (await passkeyLoginOptions(ctx.db(), ctx.services.auth)) as never,
});

export const authPasskeyLogin = defineOperation({
  id: "auth.passkeyLogin",
  kind: "command",
  idempotency: "none",
  audience: ["public"],
  summary: { en: "Sign in with a passkey.", zh: "用通行密钥登录。" },
  input: z.object({ response: z.record(z.string(), z.unknown()), accountId: z.string().max(100).optional() }),
  output: sessionOut,
  handler: (input, ctx) => passkeyLogin(ctx.db(), ctx.services.auth, { response: input.response as never, accountId: input.accountId }),
});

export const authLogout = defineOperation({
  id: "auth.logout",
  kind: "command",
  idempotency: "none",
  audience: ["supplier", "partner", "admin", "buyer"],
  summary: { en: "End this session.", zh: "退出登录。" },
  input: z.object({}),
  output: z.object({ ok: z.literal(true) }),
  async handler(_input, ctx) {
    await revokeSession(ctx.db(), session(ctx).tokenHash);
    return { ok: true as const };
  },
});

export const authMe = defineOperation({
  id: "auth.me",
  kind: "query",
  audience: ["supplier", "partner", "admin", "buyer", "agent"],
  // 任何一种授权的 AI 都可以问"我是谁、替谁办事"
  scope: ["catalog.write", "orders.fulfil", "orders.place", "wallet.pay"],
  summary: { en: "Who am I: the account, or the agent and its mandate.", zh: "当前身份：账号，或 AI 及其授权凭证。" },
  input: z.object({}),
  output: z.object({
    kind: z.string(),
    id: z.string(),
    mandateId: z.string().optional(),
    onBehalfOf: z.string().optional(),
    scopes: z.array(z.string()).nullable(),
    email: z.string().optional().describe("Signed-in person's email (only for a person's own session, never for an AI)"),
    signedInWith: z.string().optional().describe("How this session was signed in: email_code, google, passkey…"),
    passkeyRequired: z.boolean().optional().describe("Admins only: the console needs a passkey confirmation and this session has not done it yet"),
    hasPasskey: z.boolean().optional().describe("Admins only: whether this admin has any passkey yet"),
  }),
  // 人登录时返回自己的邮箱，让页面显示"当前登录的是哪个账号"；AI 调用时不返回
  async handler(_input, ctx) {
    const base = { ...ctx.actor!, scopes: ctx.scopes, ...(ctx.session?.email ? { email: ctx.session.email } : {}), ...(ctx.session?.method ? { signedInWith: ctx.session.method } : {}) };
    if (ctx.actor?.kind !== "admin" || !ctx.session?.email) return base;
    return {
      ...base,
      passkeyRequired: Boolean(ctx.services.auth.adminPasskeyRequired) && ctx.session.method !== "passkey",
      hasPasskey: (await passkeyCount(ctx.db(), ctx.session.email)) > 0,
    };
  },
});

// ---------- 授权凭证 ----------

const mandateOut = z.object({
  mandateId: z.string(),
  principal: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  agentKey: z.string().nullable().describe("Ed25519 public key when the AI signs its requests"),
  oauthClientId: z.string().nullable().describe("OAuth client when the AI was connected through sign-in"),
  scopes: z.array(z.string()),
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  limits: z.object({ perOrderUsd: z.string().optional(), totalUsd: z.string().optional() }).nullable().describe("Spending limits the buyer set, in USD"),
  spentUsd: z.string().optional().describe("Orders placed with this mandate, not counting cancelled ones"),
});

const limitsIn = z
  .object({
    perOrderUsd: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
    totalUsd: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
  })
  .optional()
  .describe("Buyer only: the most the AI may spend per order and in total (USD, including shipping). Omit for no limit.");

export const mandateIssue = defineOperation({
  id: "mandate.issue",
  kind: "command",
  audience: ["supplier", "buyer"],
  summary: {
    en: "Grant an AI agent limited rights by its Ed25519 public key. The agent then signs each request (RFC 9421) with keyid = mandateId.",
    zh: "按 AI 的 Ed25519 公钥授予有限权限。之后 AI 每次请求都用私钥签名（RFC 9421），keyid 为凭证编号。",
  },
  input: z.object({
    agentName: z.string().min(1).max(100),
    agentKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/).describe("Raw 32-byte Ed25519 public key, base64url"),
    scopes: z.array(z.string()).min(1).max(10).describe("Supplier: catalog.write"),
    expiresInDays: z.number().int().min(1).max(365).default(90),
    limits: limitsIn,
  }),
  output: z.object({ mandateId: z.string(), agentId: z.string(), expiresAt: z.string(), seq: z.number().int() }),
  handler: (input, ctx) => mandateCommands(domainKernel).issue(ctx.db(), ctx.actor!, input, { idempotencyKey: ctx.idempotencyKey }),
});

export const mandateRevoke = defineOperation({
  id: "mandate.revoke",
  kind: "command",
  audience: ["supplier", "buyer"],
  summary: { en: "Revoke a mandate immediately.", zh: "立即撤销授权凭证。" },
  input: z.object({ mandateId: z.string() }),
  output: z.object({ seq: z.number().int() }),
  handler: (input, ctx) => mandateCommands(domainKernel).revoke(ctx.db(), ctx.actor!, input, { idempotencyKey: ctx.idempotencyKey }),
});

export const mandateList = defineOperation({
  id: "mandate.list",
  kind: "query",
  audience: ["supplier", "buyer"],
  summary: { en: "My mandates.", zh: "我签发的授权凭证。" },
  input: z.object({}),
  output: z.object({ items: z.array(mandateOut) }),
  async handler(_input, ctx) {
    const items = await mandateCommands(domainKernel).list(ctx.db(), ctx.actor!);
    return { items: await Promise.all(items.map(async (m) => (m.principal.startsWith("buyer:") ? { ...m, spentUsd: await mandateSpentUsd(ctx.db(), m.mandateId) } : m))) };
  },
});

// ---------- OAuth 同意页（买家端用；AI 本身走 /oauth/* 标准端点） ----------

export const oauthRequest = defineOperation({
  id: "oauth.request",
  kind: "query",
  audience: ["buyer"],
  summary: { en: "What an AI assistant is asking for on the consent page.", zh: "同意页：哪个 AI 助手、要哪些权限。" },
  input: z.object({ requestId: z.string().max(100) }),
  output: z.object({ clientName: z.string(), redirectHost: z.string(), scopes: z.array(z.string()), expiresAt: z.string() }),
  handler: (input, ctx) => describeRequest(ctx.db(), input.requestId),
});

export const oauthApprove = defineOperation({
  id: "oauth.approve",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: {
    en: "The buyer allows an AI assistant to act within the requested rights; this issues a public mandate the buyer can revoke.",
    zh: "买家同意 AI 助手在所请求的权限内办事：签发一张公开的授权凭证，买家可随时撤销。",
  },
  input: z.object({ requestId: z.string().max(100), expiresInDays: z.number().int().min(1).max(365).default(30), limits: limitsIn }),
  output: z.object({ redirectUrl: z.string(), mandateId: z.string() }),
  handler: (input, ctx) => approveRequest(ctx.db(), ctx.actor!, input),
});

export const oauthDeny = defineOperation({
  id: "oauth.deny",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: { en: "The buyer declines an AI assistant's request.", zh: "买家拒绝 AI 助手的授权请求。" },
  input: z.object({ requestId: z.string().max(100) }),
  output: z.object({ redirectUrl: z.string() }),
  handler: (input, ctx) => denyRequest(ctx.db(), ctx.actor!, input),
});

export const partnerRegister = defineOperation({
  id: "partner.register",
  kind: "command",
  audience: ["admin"],
  summary: { en: "Register a partner who can invite suppliers.", zh: "登记可以邀请供应商的合作伙伴。" },
  input: z.object({ name: z.string().min(1).max(200), email: z.email() }),
  output: z.object({ partnerId: z.string(), seq: z.number().int() }),
  handler: (input, ctx) => partnerCommands(domainKernel).register(ctx.db(), ctx.actor!, input, { idempotencyKey: ctx.idempotencyKey }),
});

export const IDENTITY_OPERATIONS = [
  authRequestCode,
  authVerifyCode,
  authOauthNonce,
  authOauthLogin,
  authPasskeyRegisterOptions,
  authPasskeyRegister,
  authPasskeyLoginOptions,
  authPasskeyLogin,
  authLogout,
  authMe,
  mandateIssue,
  mandateRevoke,
  mandateList,
  oauthRequest,
  oauthApprove,
  oauthDeny,
  partnerRegister,
] as const;
