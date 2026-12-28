import type { DisplayRates } from "../integrations/display-fx.js";
import type { Actor, Db } from "@maollar/core";
import type { AuthConfig, Mailer } from "../auth/config.js";
import type { FileStore } from "../files/store.js";
import type { StripeClient } from "../integrations/stripe.js";
import type { CarrierQuoter, ExchangeLimits, ListingExtractor } from "@maollar/domain";
import { z } from "zod/v4";

/**
 * 协议层（docs/06 §6）：每个业务能力只定义一次，REST、OpenAPI、MCP 都由这份定义生成。
 */
export const API_VERSION = "2026-12-03";

export type Audience = "public" | "buyer" | "agent" | "supplier" | "partner" | "admin";

/** 外部服务：汇率、媒体地址等，生产与测试分别注入 */
export type Services = {
  mediaBaseUrl: string;
  auth: AuthConfig;
  mailer: Mailer;
  files: FileStore;
  /** 平台统一物流报价（4PX）；未配置时只能用商家自己的运费模板 */
  carriers: CarrierQuoter | null;
  /** 功能开关：预付余额待负责人确认合规后开放 */
  features: { wallet: boolean };
  /** Stripe 收款；账号开通前为 null */
  stripe: StripeClient | null;
  /** 平台素材识别 AI：模型未选定前 extractor 为 null */
  intake: { agentName: string; agentKey: string | null; extractor: ListingExtractor | null };
  fx(currency: string): Promise<{ usdRate: string; source: string; at: string } | null>;
  /** 买家端展示用汇率（美元折本地货币，只用于显示）；未配置时只显示美元 */
  displayRates?: (() => Promise<DisplayRates>) | undefined;
  /** Maocoin → MAO 兑换（docs/06 §13）；network 为 null 时兑换未开放。主网需负责人单独确认（AGENTS.md 第 7 条） */
  exchange: ExchangeConfig;
  /** 透明度站的二级市场价格（docs/06 §13.6）；enabled 为 false 时不显示 */
  price: { enabled: boolean; fetch(): Promise<MarketPrice | null> };
  /** 树头签名公钥（Ed25519，base64url 原始字节），公开给任何人核验签名树头 */
  treeHead: { keyId: string | null; publicKey: string | null };
};

export type ExchangeConfig = {
  network: "devnet" | "localnet" | null;
  mint: string | null;
  programId: string | null;
  reserveAddress: string | null;
  hotAddress: string | null;
  limits: ExchangeLimits;
  /** 更换收币地址的等待天数 */
  addressChangeDays: number;
  /** 邮件里冻结链接的页面，例如 https://maollar.com/freeze */
  freezeUrl: string;
};

export type MarketPrice = { priceUsd: string; source: string; url: string | null; at: string; demo: boolean };

/** 已认证的调用方：人（会话）或 AI（授权凭证签名） */
export type Caller = {
  actor: Actor;
  /** AI 的授权范围；人为 null */
  scopes: string[] | null;
  /** 人的会话（令牌哈希、邮箱），用于登出、注册通行密钥 */
  session: { tokenHash: string; email: string | null; accountId: string; method?: string | undefined } | null;
};

export type OpContext = {
  db(): Db;
  services: Services;
  actor: Actor | null;
  scopes: string[] | null;
  session: Caller["session"];
  idempotencyKey: string | null;
  apiVersion: string;
};

export type Operation<I extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> = {
  /** 稳定的操作名，如 log.head；REST 路径为 /v1/{id}，MCP 工具名相同 */
  id: string;
  kind: "query" | "command";
  audience: readonly Audience[];
  /** AI 调用时必须持有的授权范围（凭证里的 scopes），给多个时持有其一即可 */
  scope?: string | readonly string[];
  /** 写操作默认必须带幂等键；登录类操作除外 */
  idempotency?: "required" | "none";
  summary: { en: string; zh: string };
  input: I;
  output: O;
  handler(input: z.output<I>, ctx: OpContext): Promise<z.input<O>>;
};

export const defineOperation = <I extends z.ZodType, O extends z.ZodType>(op: Operation<I, O>) => op;

/** 稳定错误码，永不改名 */
export type ApiErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "IDEMPOTENCY_KEY_REQUIRED"
  | "UNSUPPORTED_VERSION"
  | "INTERNAL";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

const KERNEL_STATUS: Record<string, number> = {
  CONCURRENCY_CONFLICT: 409,
  IDEMPOTENCY_MISMATCH: 409,
  ALREADY_CAPTURED: 409,
  ALREADY_DELIVERED: 409,
  PENDING_ALREADY_RESOLVED: 409,
  NOT_CAPTURED: 422,
  REFUND_EXCEEDS_CAPTURE: 422,
  INSUFFICIENT_BALANCE: 422,
  ACCOUNT_LOCKED: 422,
  PENDING_NOT_FOUND: 404,
  INVALID_EVENT: 400,
  UNKNOWN_EVENT_TYPE: 400,
  LEDGER_INVALID: 400,
};

export type ErrorBody = { error: { code: string; message: string; detail?: unknown } };

export function toErrorBody(err: unknown): { status: number; body: ErrorBody } {
  if (err instanceof ApiError) {
    return { status: err.status, body: { error: { code: err.code, message: err.message, ...(err.detail ? { detail: err.detail } : {}) } } };
  }
  if (err instanceof z.ZodError) {
    return { status: 400, body: { error: { code: "INVALID_INPUT", message: "input does not match the schema", detail: err.issues } } };
  }
  const k = err as { name?: string; code?: string; message?: string; detail?: unknown; status?: number };
  if (k?.name === "DomainError" && k.code && k.status) {
    return { status: k.status, body: { error: { code: k.code, message: k.message ?? k.code, ...(k.detail ? { detail: k.detail } : {}) } } };
  }
  if (k?.name === "KernelError" && k.code) {
    return { status: KERNEL_STATUS[k.code] ?? 400, body: { error: { code: k.code, message: k.message ?? k.code, ...(k.detail ? { detail: k.detail } : {}) } } };
  }
  console.error(err);
  return { status: 500, body: { error: { code: "INTERNAL", message: "internal error" } } };
}

export const errorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string(), detail: z.unknown().optional() }),
});

/** 管理员还没用通行密钥确认时能调用的操作 */
const ADMIN_BEFORE_PASSKEY = new Set(["auth.me", "auth.logout", "auth.passkeyRegisterOptions", "auth.passkeyRegister"]);

/** 公开操作任何人可调；其余按调用方类型、AI 的授权范围、管理员的通行密钥确认检查 */
export function authorize(op: Operation, ctx: OpContext) {
  if (op.audience.includes("public")) return;
  if (!ctx.actor) throw new ApiError(401, "UNAUTHENTICATED", "authentication required");
  if (!op.audience.includes(ctx.actor.kind as Audience)) throw new ApiError(403, "FORBIDDEN", "not allowed for this caller");
  // 管理员用邮箱验证码或 Google 登录只算第一步：在用通行密钥确认之前，只能确认身份或添加第一把通行密钥（docs/07 B48）
  if (ctx.actor.kind === "admin" && ctx.services.auth.adminPasskeyRequired && ctx.session?.method !== "passkey" && !ADMIN_BEFORE_PASSKEY.has(op.id)) {
    throw new ApiError(403, "PASSKEY_REQUIRED", "confirm with your passkey to use the admin console");
  }
  if (ctx.actor.kind === "agent") {
    const needed = op.scope === undefined ? [] : typeof op.scope === "string" ? [op.scope] : op.scope;
    if (!needed.some((s) => ctx.scopes?.includes(s))) {
      throw new ApiError(403, "SCOPE_REQUIRED", `the mandate does not grant ${needed.join(" or ") || "this operation"}`);
    }
  }
}

export async function invoke(op: Operation, rawInput: unknown, ctx: OpContext) {
  authorize(op, ctx);
  if (op.kind === "command" && op.idempotency !== "none" && !ctx.idempotencyKey) {
    throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "commands require an Idempotency-Key");
  }
  const input = op.input.parse(rawInput ?? {});
  const output = await op.handler(input, ctx);
  return op.output.parse(output);
}
