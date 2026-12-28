import { acct, latestTreeHead, logSize, posted, readBalance, type Actor } from "@maollar/core";
import {
  domainKernel,
  exchangeCommands,
  listAnchors,
  exchangedSince,
  exchangePaused,
  maocoinBalance,
  myExchanges,
  payoutState,
  publicExchanges,
} from "@maollar/domain";
import { formatAmount, isSolanaAddress, parseAmount, type Json } from "@maollar/shared";
import { z } from "zod/v4";
import {
  enterWithTicket,
  freezeByToken,
  HOLD_DAYS,
  issueTicket,
  notify,
  requireDual,
  requireEntry,
  requireExchangeAllowed,
  securityStatus,
  sendActionCode,
  setAntiPhishing,
  totpEnable,
  applyTotpReset,
  decideResetReview,
  pendingResetReviews,
  requestResetReview,
  verifyEmailCode,
  totpSetup,
  unfreeze,
  verifyWalletProof,
  walletChallenge,
  type SensitiveAction,
} from "../auth/security.js";
import { passkeyCount, passkeyStepUpOptions, verifyPasskeyStepUp } from "../auth/human.js";
import { ApiError, defineOperation, type OpContext } from "../protocol/registry.js";

/**
 * 兑换 Maocoin → MAO 与账户安全（docs/06 §13）。
 * 只有买家本人（登录会话）能操作，AI 授权凭证一律不能兑换、不能改安全设置。
 * 兑换相关操作还要求从商城账户进入时换得的入口令牌（entry）。
 */

const ex = exchangeCommands(domainKernel);
const mao = z.string().regex(/^\d+(\.\d{1,8})?$/).describe("Maocoin amount as a decimal string, up to 8 decimals");
const address = z.string().refine(isSolanaAddress, "not a Solana address");
const code6 = z.string().regex(/^\s*\d{6}\s*$/);
const entry = z.string().min(20).max(100).describe("Entry token from exchange.enter");

function buyer(ctx: OpContext) {
  if (ctx.actor?.kind !== "buyer") throw new ApiError(403, "FORBIDDEN", "buyers only");
  return ctx.actor.id;
}
function email(ctx: OpContext) {
  const e = ctx.session?.email;
  if (!e) throw new ApiError(400, "EMAIL_REQUIRED", "add an e-mail address to your account first");
  return e;
}
function enabled(ctx: OpContext) {
  if (!ctx.services.exchange.network) throw new ApiError(503, "EXCHANGE_DISABLED", "exchange is not available yet");
}
const norm = (amount: string) => formatAmount(parseAmount(amount));

async function freezeNotice(ctx: OpContext, buyerRef: string, what: { en: string; zh: string }) {
  await notify(ctx.db(), ctx.services.auth, ctx.services.mailer, { buyerRef, email: email(ctx), what, freezeBaseUrl: ctx.services.exchange.freezeUrl });
}

// ---------- 余额与安全设置 ----------

const balanceOut = z.object({ available: z.string(), frozen: z.string(), exchanging: z.string() });

export const maocoinBalanceOp = defineOperation({
  id: "maocoin.balance",
  kind: "query",
  audience: ["buyer"],
  summary: { en: "The buyer's Maocoin: available, frozen until delivery, and being exchanged.", zh: "买家的 Maocoin：可用、等待收货解冻、兑换处理中。" },
  input: z.object({}),
  output: balanceOut,
  handler: async (_input, ctx) => maocoinBalance(ctx.db(), buyer(ctx)),
});

const securityOut = z.object({
  totpEnabled: z.boolean(),
  antiPhishing: z.string().nullable(),
  hold: z.object({ until: z.string(), reason: z.string() }).nullable(),
  frozen: z.boolean(),
  resetReview: z.object({ status: z.enum(["pending", "approved", "rejected"]), requestedAt: z.string(), decidedAt: z.string().nullable() }).nullable(),
});

export const securityStatusOp = defineOperation({
  id: "security.status",
  kind: "query",
  audience: ["buyer"],
  summary: { en: "Authenticator, anti-phishing code and waiting period of the account.", zh: "账户的身份验证器、防钓鱼码和冷静期。" },
  input: z.object({}),
  output: securityOut.extend({ passkeys: z.number().int() }),
  handler: async (_input, ctx) => ({
    ...(await securityStatus(ctx.db(), buyer(ctx))),
    passkeys: ctx.session?.email ? await passkeyCount(ctx.db(), ctx.session.email) : 0,
  }),
});

const sendCodeIn = z.discriminatedUnion("action", [
  z.object({ action: z.literal("totp.enable") }),
  z.object({ action: z.literal("totp.reset") }),
  z.object({ action: z.literal("antiPhishing.set"), code: z.string().max(40) }),
  z.object({ action: z.literal("address.bind"), entry, address }),
  z.object({ action: z.literal("address.change"), entry, address }),
  z.object({ action: z.literal("exchange"), entry, amount: mao }),
]);

/** 每种操作的邮箱验证码绑定的参数：发码时和核对时用同一个函数计算 */
async function paramsFor(ctx: OpContext, buyerRef: string, input: z.output<typeof sendCodeIn>): Promise<{ [k: string]: Json }> {
  switch (input.action) {
    case "totp.enable":
    case "totp.reset":
      return {};
    case "antiPhishing.set":
      return { code: input.code.trim() };
    case "address.bind":
    case "address.change":
      return { address: input.address };
    case "exchange": {
      const payout = await payoutState(ctx.db(), buyerRef);
      if (!payout) throw new ApiError(409, "INVALID_STATE", "bind a payout address first");
      return { amount: norm(input.amount), address: payout.address };
    }
  }
}

export const securitySendCode = defineOperation({
  id: "security.sendCode",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: {
    en: "E-mail a code for one sensitive action. The e-mail states the action and is valid only for it.",
    zh: "为一项关键操作发送邮箱验证码。邮件写明操作内容，验证码只对这一次操作有效。",
  },
  input: sendCodeIn,
  output: z.object({ sent: z.boolean(), expiresAt: z.string() }),
  async handler(input, ctx) {
    const buyerRef = buyer(ctx);
    if ("entry" in input) {
      enabled(ctx);
      await requireEntry(ctx.db(), buyerRef, input.entry);
    }
    const params = await paramsFor(ctx, buyerRef, input);
    return sendActionCode(ctx.db(), ctx.services.auth, ctx.services.mailer, { buyerRef, email: email(ctx), action: input.action as SensitiveAction, params });
  },
});

export const securityTotpSetup = defineOperation({
  id: "security.totpSetup",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: { en: "Start setting up an authenticator app: returns the secret to scan.", zh: "开始设置身份验证器：返回要扫描的密钥。" },
  input: z.object({}),
  output: z.object({ secret: z.string(), otpauthUri: z.string() }),
  handler: async (_input, ctx) => totpSetup(ctx.db(), ctx.services.auth, buyer(ctx), email(ctx)),
});

export const securityTotpEnable = defineOperation({
  id: "security.totpEnable",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: { en: "Finish setting up the authenticator with a code from the app and a code from e-mail.", zh: "用验证器上的码和邮箱验证码完成设置。" },
  input: z.object({ totpCode: code6, emailCode: code6 }),
  output: z.object({ enabled: z.boolean() }),
  async handler(input, ctx) {
    const buyerRef = buyer(ctx);
    const r = await totpEnable(ctx.db(), ctx.services.auth, buyerRef, input);
    await freezeNotice(ctx, buyerRef, { en: "An authenticator was turned on for your MaoMall account", zh: "你的猫楽商城账户开通了身份验证器" });
    return r;
  },
});

export const securityPasskeyOptions = defineOperation({
  id: "security.passkeyOptions",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: { en: "Options for navigator.credentials.get() to confirm a sensitive action with your passkey.", zh: "用通行密钥确认敏感操作的参数。" },
  input: z.object({ purpose: z.enum(["totp.reset"]) }),
  output: z.record(z.string(), z.unknown()),
  handler: async (input, ctx) => (await passkeyStepUpOptions(ctx.db(), ctx.services.auth, email(ctx), input.purpose)) as unknown as Record<string, unknown>,
});

export const securityTotpReset = defineOperation({
  id: "security.totpReset",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: {
    en: `Remove a lost authenticator with an e-mail code and your passkey. Without a passkey, use security.totpResetReview. Exchange is unavailable for ${HOLD_DAYS} days afterwards.`,
    zh: `用邮箱验证码和通行密钥移除丢失的身份验证器；没有通行密钥的用 security.totpResetReview 申请人工审核。之后 ${HOLD_DAYS} 天内不能兑换。`,
  },
  input: z.object({ emailCode: code6, passkey: z.record(z.string(), z.unknown()) }),
  output: z.object({ holdUntil: z.string() }),
  async handler(input, ctx) {
    const buyerRef = buyer(ctx);
    const db = ctx.db();
    await verifyPasskeyStepUp(db, ctx.services.auth, email(ctx), "totp.reset", input.passkey as never);
    await verifyEmailCode(db, ctx.services.auth, buyerRef, "totp.reset", {}, input.emailCode);
    const r = await applyTotpReset(db, buyerRef, "totp.reset");
    await freezeNotice(ctx, buyerRef, {
      en: `The authenticator was removed from your MaoMall account. Exchange is unavailable until ${r.holdUntil}`,
      zh: `你的猫楽商城账户移除了身份验证器，${r.holdUntil} 之前不能兑换`,
    });
    return r;
  },
});

const reviewOut = z.object({ id: z.string(), status: z.enum(["pending", "approved", "rejected"]), requestedAt: z.string() });

export const securityTotpResetReview = defineOperation({
  id: "security.totpResetReview",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: {
    en: "No passkey: ask support to review a request to remove the authenticator. Support confirms your identity before approving.",
    zh: "没有通行密钥：申请人工审核移除身份验证器，平台核实身份后才会通过。",
  },
  input: z.object({ emailCode: code6 }),
  output: reviewOut,
  async handler(input, ctx) {
    const buyerRef = buyer(ctx);
    const db = ctx.db();
    if ((await passkeyCount(db, email(ctx))) > 0) throw new ApiError(409, "USE_PASSKEY", "confirm with your passkey instead");
    await verifyEmailCode(db, ctx.services.auth, buyerRef, "totp.reset", {}, input.emailCode);
    const r = await requestResetReview(db, buyerRef);
    await freezeNotice(ctx, buyerRef, {
      en: "A request to remove the authenticator from your MaoMall account was sent to support for review. Support will contact you before approving it",
      zh: "有人提交了移除你猫楽商城账户身份验证器的申请，平台核实身份后才会处理",
    });
    return { id: r.id, status: r.status, requestedAt: r.requestedAt };
  },
});

async function buyerEmail(ctx: OpContext, buyerRef: string) {
  const { rows } = await ctx.db().query<{ email: string }>("SELECT email FROM accounts WHERE id = $1", [`buyer:${buyerRef}`]);
  return rows[0]?.email ?? null;
}

export const securityResetReviews = defineOperation({
  id: "security.resetReviews",
  kind: "query",
  audience: ["admin"],
  summary: { en: "Pending requests to remove an authenticator, with facts to help confirm the buyer's identity.", zh: "待审核的移除身份验证器申请，以及核实身份用的信息。" },
  input: z.object({}),
  output: z.object({
    items: z.array(
      reviewOut.extend({
        buyerRef: z.string(),
        email: z.string().nullable(),
        orders: z.number().int(),
        payoutBound: z.boolean(),
        maocoinAvailable: z.string(),
      }),
    ),
  }),
  async handler(_input, ctx) {
    const db = ctx.db();
    const items = [];
    for (const r of await pendingResetReviews(db)) {
      const { rows } = await db.query<{ n: string }>("SELECT count(*)::text AS n FROM orders_view WHERE buyer_ref = $1", [r.buyerRef]);
      items.push({
        id: r.id,
        status: r.status,
        requestedAt: r.requestedAt,
        buyerRef: r.buyerRef,
        email: await buyerEmail(ctx, r.buyerRef),
        orders: Number(rows[0]?.n ?? 0),
        payoutBound: Boolean(await payoutState(db, r.buyerRef)),
        maocoinAvailable: (await maocoinBalance(db, r.buyerRef)).available,
      });
    }
    return { items };
  },
});

export const securityDecideReset = defineOperation({
  id: "security.decideReset",
  kind: "command",
  idempotency: "none",
  audience: ["admin"],
  summary: {
    en: `Approve or reject a request to remove an authenticator after confirming the buyer's identity. Approval starts a ${HOLD_DAYS}-day waiting period.`,
    zh: `核实买家身份后通过或拒绝移除身份验证器的申请。通过后进入 ${HOLD_DAYS} 天冷静期。`,
  },
  input: z.object({ id: z.string().max(40), decision: z.enum(["approve", "reject"]), note: z.string().max(500).optional() }),
  output: z.object({ status: z.enum(["approved", "rejected"]), holdUntil: z.string().nullable() }),
  async handler(input, ctx) {
    const r = await decideResetReview(ctx.db(), { id: input.id, decision: input.decision, adminId: ctx.actor!.id, note: input.note });
    const to = await buyerEmail(ctx, r.review.buyerRef);
    if (to) {
      await notify(ctx.db(), ctx.services.auth, ctx.services.mailer, {
        buyerRef: r.review.buyerRef,
        email: to,
        freezeBaseUrl: ctx.services.exchange.freezeUrl,
        what:
          input.decision === "approve"
            ? {
                en: `Support approved removing the authenticator from your MaoMall account. Exchange is unavailable until ${r.holdUntil}`,
                zh: `平台已通过移除你猫楽商城账户身份验证器的申请，${r.holdUntil} 之前不能兑换`,
              }
            : { en: "Support did not approve removing the authenticator from your MaoMall account", zh: "平台未通过移除你猫楽商城账户身份验证器的申请" },
      });
    }
    return { status: r.review.status as "approved" | "rejected", holdUntil: r.holdUntil };
  },
});

export const securitySetAntiPhishing = defineOperation({
  id: "security.setAntiPhishing",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: { en: "Set the anti-phishing code that every MaoMall e-mail will show.", zh: "设置防钓鱼码，之后猫楽商城的每封邮件都会带上。" },
  input: z.object({ code: z.string().max(40), totpCode: code6.optional(), emailCode: code6 }),
  output: z.object({ antiPhishing: z.string() }),
  handler: async (input, ctx) => setAntiPhishing(ctx.db(), ctx.services.auth, buyer(ctx), input),
});

export const securityFreeze = defineOperation({
  id: "security.freeze",
  kind: "command",
  idempotency: "none",
  audience: ["public"],
  summary: {
    en: "Freeze exchange for an account using the link from a security e-mail. Unfreezing needs support.",
    zh: "用安全提醒邮件里的链接冻结账户的兑换，并撤销待生效的地址更换。解冻需要联系平台。",
  },
  input: z.object({ token: z.string().min(20).max(100) }),
  output: z.object({ frozen: z.literal(true) }),
  async handler(input, ctx) {
    const buyerRef = await freezeByToken(ctx.db(), input.token);
    await ex.cancelAddressChange(ctx.db(), { kind: "system", id: "freeze-link" }, buyerRef, "freeze");
    return { frozen: true as const };
  },
});

export const securityUnfreeze = defineOperation({
  id: "security.unfreeze",
  kind: "command",
  idempotency: "none",
  audience: ["admin"],
  summary: { en: "Unfreeze exchange for an account after confirming with the buyer.", zh: "与买家确认后解冻其兑换。" },
  input: z.object({ buyerRef: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  async handler(input, ctx) {
    await unfreeze(ctx.db(), input.buyerRef);
    return { ok: true as const };
  },
});

// ---------- 兑换入口与状态 ----------

export const exchangeTicket = defineOperation({
  id: "exchange.ticket",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: { en: "One-time ticket to open the exchange page from the account (valid 60 seconds).", zh: "从商城账户打开兑换页的一次性票据（60 秒有效）。" },
  input: z.object({}),
  output: z.object({ ticket: z.string(), expiresAt: z.string() }),
  async handler(_input, ctx) {
    enabled(ctx);
    return issueTicket(ctx.db(), buyer(ctx));
  },
});

export const exchangeEnter = defineOperation({
  id: "exchange.enter",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: { en: "Exchange the one-time ticket for an entry token (valid 15 minutes).", zh: "用一次性票据换取入口令牌（15 分钟有效）。" },
  input: z.object({ ticket: z.string().min(20).max(100) }),
  output: z.object({ entry: z.string(), expiresAt: z.string() }),
  async handler(input, ctx) {
    enabled(ctx);
    return enterWithTicket(ctx.db(), buyer(ctx), input.ticket);
  },
});

const exchangeRowOut = z.object({
  exchangeId: z.string(),
  amount: z.string(),
  address: z.string(),
  status: z.enum(["requested", "settled", "failed"]),
  requestedAt: z.string(),
  resolvedAt: z.string().nullable(),
  txSignature: z.string().nullable(),
  reason: z.string().nullable(),
});

const payoutOut = z
  .object({
    address: z.string(),
    wallet: z.string(),
    boundAt: z.string(),
    pending: z.object({ address: z.string(), wallet: z.string(), effectiveAt: z.string() }).nullable(),
  })
  .nullable();

const limitsOut = z.object({ minimum: z.string(), perTx: z.string(), perUserDay: z.string(), platformDay: z.string() });

export const exchangeStatus = defineOperation({
  id: "exchange.status",
  kind: "query",
  audience: ["buyer"],
  summary: { en: "Everything the exchange page needs: balance, security, payout address, limits and history.", zh: "兑换页所需的全部信息：余额、安全设置、收币地址、上限和记录。" },
  input: z.object({ entry }),
  output: z.object({
    network: z.string(),
    mint: z.string().nullable(),
    balance: balanceOut,
    security: securityOut,
    payout: payoutOut,
    limits: limitsOut,
    usedToday: z.string(),
    paused: z.object({ paused: z.boolean(), reason: z.string().nullable() }),
    addressChangeDays: z.number().int(),
    exchanges: z.array(exchangeRowOut),
  }),
  async handler(input, ctx) {
    enabled(ctx);
    const buyerRef = buyer(ctx);
    const db = ctx.db();
    await requireEntry(db, buyerRef, input.entry);
    const cfg = ctx.services.exchange;
    const p = await exchangePaused(db);
    return {
      network: cfg.network!,
      mint: cfg.mint,
      balance: await maocoinBalance(db, buyerRef),
      security: await securityStatus(db, buyerRef),
      payout: await payoutState(db, buyerRef),
      limits: cfg.limits,
      usedToday: formatAmount(await exchangedSince(db, new Date(Date.now() - 86400_000), buyerRef)),
      paused: { paused: p.paused, reason: p.reason },
      addressChangeDays: cfg.addressChangeDays,
      exchanges: await myExchanges(db, buyerRef),
    };
  },
});

// ---------- 收币地址 ----------

export const exchangeWalletChallenge = defineOperation({
  id: "exchange.walletChallenge",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: {
    en: "Text for the wallet to sign (Sign-In With Solana). Signing text proves the address is yours and cannot move assets.",
    zh: "让钱包签名的文字（Sign-In With Solana）。签文字只证明地址属于你，不能转走任何资产。",
  },
  input: z.object({ entry, address, origin: z.string().url() }),
  output: z.object({
    domain: z.string(),
    address: z.string(),
    statement: z.string(),
    uri: z.string(),
    version: z.string(),
    nonce: z.string(),
    issuedAt: z.string(),
    expirationTime: z.string(),
  }),
  async handler(input, ctx) {
    enabled(ctx);
    const buyerRef = buyer(ctx);
    await requireEntry(ctx.db(), buyerRef, input.entry);
    return walletChallenge(ctx.db(), buyerRef, { address: input.address, origin: input.origin }, ctx.services.auth);
  },
});

const bindIn = z.object({
  entry,
  address,
  wallet: z.string().min(1).max(40),
  signedMessage: z.string().max(4000).describe("base64 of the exact bytes the wallet signed"),
  signature: z.string().max(200).describe("base64 Ed25519 signature"),
  totpCode: code6,
  emailCode: code6,
});

export const exchangeBindAddress = defineOperation({
  id: "exchange.bindAddress",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: { en: "Bind the payout address once. It is locked afterwards.", zh: "绑定收币地址，绑定后锁定。" },
  input: bindIn,
  output: z.object({ address: z.string() }),
  async handler(input, ctx) {
    enabled(ctx);
    const buyerRef = buyer(ctx);
    const db = ctx.db();
    await requireEntry(db, buyerRef, input.entry);
    await requireExchangeAllowed(db, buyerRef);
    if (await payoutState(db, buyerRef)) throw new ApiError(409, "ALREADY_BOUND", "a payout address is already bound; request a change instead");
    await verifyWalletProof(db, ctx.services.auth, buyerRef, input);
    await requireDual(db, ctx.services.auth, buyerRef, { action: "address.bind", params: { address: input.address }, totpCode: input.totpCode, emailCode: input.emailCode });
    await ex.bindAddress(db, ctx.actor as Actor, buyerRef, { address: input.address, wallet: input.wallet });
    await freezeNotice(ctx, buyerRef, {
      en: `A payout address ending …${input.address.slice(-4)} was bound to your MaoMall account`,
      zh: `你的猫楽商城账户绑定了收币地址（尾号 …${input.address.slice(-4)}）`,
    });
    return { address: input.address };
  },
});

export const exchangeChangeAddress = defineOperation({
  id: "exchange.changeAddress",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: {
    en: "Request a new payout address. It takes effect after the waiting period; exchange is unavailable until then.",
    zh: "申请更换收币地址：等待期满后生效，期间不能兑换。",
  },
  input: bindIn,
  output: z.object({ effectiveAt: z.string() }),
  async handler(input, ctx) {
    enabled(ctx);
    const buyerRef = buyer(ctx);
    const db = ctx.db();
    await requireEntry(db, buyerRef, input.entry);
    await requireExchangeAllowed(db, buyerRef);
    await verifyWalletProof(db, ctx.services.auth, buyerRef, input);
    await requireDual(db, ctx.services.auth, buyerRef, { action: "address.change", params: { address: input.address }, totpCode: input.totpCode, emailCode: input.emailCode });
    const effectiveAt = new Date(Date.now() + ctx.services.exchange.addressChangeDays * 86400_000).toISOString();
    await ex.requestAddressChange(db, ctx.actor as Actor, buyerRef, { address: input.address, wallet: input.wallet, effectiveAt });
    await freezeNotice(ctx, buyerRef, {
      en: `A change of payout address to the one ending …${input.address.slice(-4)} was requested. It takes effect at ${effectiveAt}`,
      zh: `有人申请把收币地址改为尾号 …${input.address.slice(-4)} 的地址，将于 ${effectiveAt} 生效`,
    });
    return { effectiveAt };
  },
});

export const exchangeCancelAddressChange = defineOperation({
  id: "exchange.cancelAddressChange",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: { en: "Cancel a pending payout address change.", zh: "撤销待生效的收币地址更换。" },
  input: z.object({ entry }),
  output: z.object({ cancelled: z.boolean() }),
  async handler(input, ctx) {
    enabled(ctx);
    const buyerRef = buyer(ctx);
    await requireEntry(ctx.db(), buyerRef, input.entry);
    return ex.cancelAddressChange(ctx.db(), ctx.actor as Actor, buyerRef, "buyer");
  },
});

// ---------- 兑换 ----------

export const exchangeRequest = defineOperation({
  id: "exchange.request",
  kind: "command",
  idempotency: "none",
  audience: ["buyer"],
  summary: {
    en: "Exchange Maocoin for MAO, sent to the locked payout address. Needs the authenticator code and the e-mail code.",
    zh: "把 Maocoin 兑换为 MAO，发往已锁定的收币地址。需要身份验证器的码和邮箱验证码。",
  },
  input: z.object({ entry, amount: mao, totpCode: code6, emailCode: code6 }),
  output: z.object({ exchangeId: z.string(), amount: z.string(), address: z.string() }),
  async handler(input, ctx) {
    enabled(ctx);
    const buyerRef = buyer(ctx);
    const db = ctx.db();
    await requireEntry(db, buyerRef, input.entry);
    await requireExchangeAllowed(db, buyerRef);
    const payout = await payoutState(db, buyerRef);
    if (!payout) throw new ApiError(409, "INVALID_STATE", "bind a payout address first");
    const amount = norm(input.amount);
    await requireDual(db, ctx.services.auth, buyerRef, { action: "exchange", params: { amount, address: payout.address }, totpCode: input.totpCode, emailCode: input.emailCode });
    const r = await ex.request(db, ctx.actor as Actor, buyerRef, { amount, limits: ctx.services.exchange.limits });
    return { exchangeId: r.exchangeId, amount: r.amount, address: r.address };
  },
});

// ---------- 管理 ----------

export const exchangePause = defineOperation({
  id: "exchange.pause",
  kind: "command",
  idempotency: "none",
  audience: ["admin"],
  summary: { en: "Pause all exchanges. Recorded in the public log.", zh: "暂停全部兑换，记入公开日志。" },
  input: z.object({ reason: z.string().min(1).max(200) }),
  output: z.object({ changed: z.boolean() }),
  handler: async (input, ctx) => ex.pause(ctx.db(), ctx.actor!, input.reason),
});

export const exchangeResume = defineOperation({
  id: "exchange.resume",
  kind: "command",
  idempotency: "none",
  audience: ["admin"],
  summary: { en: "Resume exchanges after checking the cause of a pause. Recorded in the public log.", zh: "查明暂停原因后恢复兑换，记入公开日志。" },
  input: z.object({ note: z.string().max(200).optional() }),
  output: z.object({ changed: z.boolean() }),
  handler: async (input, ctx) => ex.resume(ctx.db(), ctx.actor!, input.note),
});

// ---------- 公开（透明度站） ----------

const sumBalances = async (ctx: OpContext, like: string) => {
  const { rows } = await ctx
    .db()
    .query<{ cp: string; dp: string; cpend: string; dpend: string }>(
      `SELECT COALESCE(SUM(credits_posted),0)::text AS cp, COALESCE(SUM(debits_posted),0)::text AS dp,
              COALESCE(SUM(credits_pending),0)::text AS cpend, COALESCE(SUM(debits_pending),0)::text AS dpend
         FROM ledger_balances WHERE account LIKE $1`,
      [like],
    );
  const r = rows[0]!;
  return { cp: parseAmount(r.cp), dp: parseAmount(r.dp), cpend: parseAmount(r.cpend), dpend: parseAmount(r.dpend) };
};

export const transparencySummary = defineOperation({
  id: "transparency.summary",
  kind: "query",
  audience: ["public"],
  summary: {
    en: "Public totals anyone can check: fund, operating budget, platform profit (always zero), Maocoin issued and exchanged, on-chain reconciliation.",
    zh: "任何人都能核对的公开汇总：基金、经营预算、平台利润（恒为 0）、Maocoin 发行与兑换、链上对账。",
  },
  input: z.object({}),
  output: z.object({
    usd: z.object({ fundReserve: z.string(), operatingBudget: z.string(), platformProfit: z.string() }),
    maocoin: z.object({
      issued: z.string(),
      tiersIssued: z.array(z.object({ tier: z.number().int(), amount: z.string() })),
      rewardedAvailable: z.string(),
      rewardedFrozen: z.string(),
      exchanging: z.string(),
      exchangedOnchain: z.string(),
    }),
    exchange: z.object({
      network: z.string().nullable(),
      mint: z.string().nullable(),
      programId: z.string().nullable(),
      reserveAddress: z.string().nullable(),
      hotAddress: z.string().nullable(),
      paused: z.boolean(),
      pausedReason: z.string().nullable(),
      pausedAt: z.string().nullable(),
      limits: limitsOut,
      reconciliation: z
        .object({ at: z.string(), ok: z.boolean(), mintSupply: z.string(), reserveBalance: z.string(), hotBalance: z.string(), ledgerOnchain: z.string(), detail: z.unknown() })
        .nullable(),
    }),
    log: z.object({ size: z.number().int(), rootHash: z.string().nullable(), signedAt: z.string().nullable() }),
    /** 是否显示二级市场价格（开关，docs/06 §13.6）；开着但暂无行情时 price 为 null */
    priceShown: z.boolean(),
    price: z.object({ priceUsd: z.string(), source: z.string(), url: z.string().nullable(), at: z.string(), demo: z.boolean() }).nullable(),
  }),
  async handler(_input, ctx) {
    const db = ctx.db();
    const bal = async (code: string) => formatAmount(posted(await readBalance(db, code)));
    const { rows: tiers } = await db.query<{ account: string; cp: string }>(
      "SELECT account, credits_posted::text AS cp FROM ledger_balances WHERE account LIKE 'MAOCOIN:issuance:tier:%'",
    );
    const tiersIssued = tiers
      .map((t) => ({ tier: Number(t.account.split(":").pop()), amount: formatAmount(parseAmount(t.cp)) }))
      .sort((a, b) => a.tier - b.tier);
    const buyers = await sumBalances(ctx, "MAOCOIN:buyer:%");
    const onchain = await readBalance(db, acct.onchain);
    const p = await exchangePaused(db);
    const { rows: snaps } = await db.query<Record<string, unknown>>("SELECT * FROM chain_snapshots ORDER BY at DESC LIMIT 1");
    const s = snaps[0];
    const head = await latestTreeHead(db);
    const cfg = ctx.services.exchange;
    let price = null;
    if (ctx.services.price.enabled) {
      try {
        price = await ctx.services.price.fetch();
      } catch {
        price = null;
      }
    }
    return {
      usd: { fundReserve: await bal(acct.fund), operatingBudget: await bal(acct.ops), platformProfit: await bal(acct.profit) },
      maocoin: {
        issued: formatAmount(tiers.reduce((sum, t) => sum + parseAmount(t.cp), 0n)),
        tiersIssued,
        rewardedAvailable: formatAmount(buyers.cp - buyers.dp - buyers.dpend),
        rewardedFrozen: formatAmount(buyers.cpend),
        exchanging: formatAmount(onchain.creditsPending),
        exchangedOnchain: formatAmount(onchain.creditsPosted),
      },
      exchange: {
        network: cfg.network,
        mint: cfg.mint,
        programId: cfg.programId,
        reserveAddress: cfg.reserveAddress,
        hotAddress: cfg.hotAddress,
        paused: p.paused,
        pausedReason: p.reason,
        pausedAt: p.changedAt,
        limits: cfg.limits,
        reconciliation: s
          ? {
              at: new Date(String(s.at)).toISOString(),
              ok: Boolean(s.ok),
              mintSupply: formatAmount(parseAmount(String(s.mint_supply))),
              reserveBalance: formatAmount(parseAmount(String(s.reserve_balance))),
              hotBalance: formatAmount(parseAmount(String(s.hot_balance))),
              ledgerOnchain: formatAmount(parseAmount(String(s.ledger_onchain))),
              detail: typeof s.detail === "string" ? JSON.parse(s.detail) : s.detail,
            }
          : null,
      },
      log: { size: await logSize(db), rootHash: head?.rootHash ?? null, signedAt: head?.timestamp ?? null },
      priceShown: ctx.services.price.enabled,
      price,
    };
  },
});

export const exchangePublic = defineOperation({
  id: "exchange.public",
  kind: "query",
  audience: ["public"],
  summary: {
    en: "Recent exchanges without buyer identities. Each settled one links to its on-chain transaction.",
    zh: "最近的兑换记录，不含买家身份。已完成的每一笔都对应链上交易。",
  },
  input: z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) }),
  output: z.object({ network: z.string().nullable(), exchanges: z.array(exchangeRowOut) }),
  handler: async (input, ctx) => ({ network: ctx.services.exchange.network, exchanges: await publicExchanges(ctx.db(), input.limit) }),
});

export const logAnchors = defineOperation({
  id: "log.anchors",
  kind: "query",
  audience: ["public"],
  summary: {
    en: "Signed tree heads whose root hash was written to Solana in a memo transaction, with the key that signs tree heads.",
    zh: "根哈希已写进 Solana Memo 交易的签名树头，以及签名树头的公钥。",
  },
  input: z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }),
  output: z.object({
    keyId: z.string().nullable(),
    publicKey: z.string().nullable().describe("Ed25519 public key, base64url of the raw 32 bytes"),
    memoFormat: z.string(),
    anchors: z.array(z.object({ network: z.string(), treeSize: z.number().int(), rootHash: z.string(), txSignature: z.string(), anchoredAt: z.string() })),
  }),
  handler: async (input, ctx) => ({
    keyId: ctx.services.treeHead.keyId,
    publicKey: ctx.services.treeHead.publicKey,
    memoFormat: "maomall:tree-head:v1:{treeSize}:{rootHash}",
    anchors: await listAnchors(ctx.db(), input.limit),
  }),
});

export const EXCHANGE_OPERATIONS = [
  logAnchors,
  maocoinBalanceOp,
  securityStatusOp,
  securitySendCode,
  securityTotpSetup,
  securityTotpEnable,
  securityPasskeyOptions,
  securityTotpReset,
  securityTotpResetReview,
  securityResetReviews,
  securityDecideReset,
  securitySetAntiPhishing,
  securityFreeze,
  securityUnfreeze,
  exchangeTicket,
  exchangeEnter,
  exchangeStatus,
  exchangeWalletChallenge,
  exchangeBindAddress,
  exchangeChangeAddress,
  exchangeCancelAddressChange,
  exchangeRequest,
  exchangePause,
  exchangeResume,
  transparencySummary,
  exchangePublic,
] as const;
