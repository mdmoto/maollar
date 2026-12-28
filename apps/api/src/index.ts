import { fromPostgresJs, POSTGRES_JS_OPTIONS } from "@maollar/core";
import { autoConfirmDeliveries, cachedQuoter, domainKernel, repriceAll, warmShippingQuotes, withReferenceRates } from "@maollar/domain";
import postgres from "postgres";
import { createApp } from "./app.js";
import { adminNotifier } from "./payments/notify.js";
import { reconcileRefunds } from "./payments/stripe-payments.js";
import { SETTLEMENT_WEEKDAY, weeklySettlementDigest } from "./payments/weekly-settlement.js";
import { parseAdmins, unconfiguredMailer } from "./auth/config.js";
import { cleanupOAuth } from "./auth/oauth.js";
import { r2Store } from "./files/store.js";
import { airwallexFx } from "./integrations/airwallex.js";
import { dexscreenerPrice } from "./integrations/dexscreener.js";
import { cloudflareMailer, type SendEmailBinding } from "./integrations/cloudflare-email.js";
import { displayRatesFetcher } from "./integrations/display-fx.js";
import { fourPxQuoter } from "./integrations/fourpx.js";
import { geminiExtractor } from "./integrations/gemini.js";
import { stripeClient } from "./integrations/stripe.js";
import { OPERATIONS } from "./operations/index.js";
import type { Services } from "./protocol/registry.js";

/**
 * Cloudflare Workers 入口。
 * 普通变量写在 wrangler.toml；密钥用 `wrangler secret put` 设置，绝不进仓库：
 *   AUTH_PEPPER、ADMINS、AIRWALLEX_CLIENT_ID、AIRWALLEX_API_KEY、GEMINI_API_KEY、STRIPE_SECRET_KEY、STRIPE_WEBHOOK_SECRET、FOURPX_APP_KEY、FOURPX_APP_SECRET
 */
type Env = {
  APP_VERSION: string;
  ENVIRONMENT: string;
  /** 只用于预览环境：没有 Airwallex 时的固定人民币兑美元汇率，例如 "0.1381" */
  FX_FIXED_CNY_USD?: string;
  /** Open Exchange Rates 的 app id（可选，展示用汇率；没有时用免费的 ExchangeRate-API） */
  OER_APP_ID?: string;
  MEDIA_BASE_URL?: string;
  RP_ID?: string;
  ORIGINS?: string;
  /** 买家端 OAuth 同意页，默认为 ORIGINS 第一个来源 + /authorize */
  CONSENT_URL?: string;
  ADMINS?: string;
  AUTH_PEPPER?: string;
  /** Neon，经 Hyperdrive */
  DB?: { connectionString: string };
  /** R2 私有桶 */
  FILES?: Parameters<typeof r2Store>[0];
  /** Cloudflare Email Service 绑定与发件人 */
  EMAIL?: SendEmailBinding;
  MAIL_FROM?: string;
  /** Airwallex（汇率与供应商付款）；AIRWALLEX_ENV = sandbox | production */
  AIRWALLEX_CLIENT_ID?: string;
  AIRWALLEX_API_KEY?: string;
  AIRWALLEX_ENV?: "sandbox" | "production";
  WALLET_ENABLED?: string;
  /** 4PX（递四方）平台物流 */
  FOURPX_APP_KEY?: string;
  FOURPX_APP_SECRET?: string;
  /** Stripe 买家收款（密钥） */
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  /** 付款完成/取消后跳回的前端地址，{orderId} 会被替换 */
  CHECKOUT_SUCCESS_URL?: string;
  CHECKOUT_CANCEL_URL?: string;
  /** Gemini 素材识别 */
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  /** Google / Apple 登录的 Client ID（逗号分隔，公开值） */
  GOOGLE_CLIENT_IDS?: string;
  /** "true"：管理员必须用通行密钥登录（部署脚本在后台网址属于通行密钥域名时才设）*/
  ADMIN_PASSKEY_REQUIRED?: string;
  APPLE_CLIENT_IDS?: string;
  /** 平台素材识别 AI 的 Ed25519 公钥（base64url），商家授权时使用 */
  INTAKE_AGENT_PUBLIC_KEY?: string;
  /** 兑换（docs/06 §13）：EXCHANGE_NETWORK = devnet 时开放；不设则关闭。主网需负责人单独确认后另行加入 */
  EXCHANGE_NETWORK?: string;
  MAO_MINT?: string;
  /** 链上程序地址；MAO_RESERVE_ADDRESS 填程序的发放金库地址，MAO_HOT_ADDRESS 填兑换签名人地址（devnet-setup 输出） */
  MAO_PROGRAM_ID?: string;
  MAO_RESERVE_ADDRESS?: string;
  MAO_HOT_ADDRESS?: string;
  /** "最少,单笔上限,每人每日,全平台每日"，例如 "1,5000,20000,1000000"（数额待定，docs/07 A26） */
  EXCHANGE_LIMITS?: string;
  /** 透明度站显示二级市场价格（docs/06 §13.6） */
  PRICE_ENABLED?: string;
  /** 树头签名公钥（base64url 原始 32 字节）和编号；私钥只在签名服务上 */
  TREE_HEAD_KEY_ID?: string;
  TREE_HEAD_PUBLIC_KEY?: string;
};

const list = (s: string | undefined) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);

// 同一个 Worker 实例内复用 Airwallex 访问令牌
let fxMemo: { key: string; fn: Services["fx"] } | null = null;
function fxFor(e: Env): Services["fx"] {
  if (!e.AIRWALLEX_CLIENT_ID || !e.AIRWALLEX_API_KEY) {
    // 预览环境没有 Airwallex 时用固定的演示汇率，只在 ENVIRONMENT = "preview" 时生效，生产环境不会用到
    const fixed = e.ENVIRONMENT === "preview" ? e.FX_FIXED_CNY_USD : undefined;
    if (fixed && /^\d+\.\d+$/.test(fixed)) return async (c) => (c === "CNY" ? { usdRate: fixed, source: "preview-fixed", at: new Date().toISOString() } : null);
    return async () => null;
  }
  const environment = e.AIRWALLEX_ENV === "production" ? "production" : "sandbox";
  const key = `${e.AIRWALLEX_CLIENT_ID}:${environment}`;
  if (fxMemo?.key !== key) fxMemo = { key, fn: airwallexFx({ clientId: e.AIRWALLEX_CLIENT_ID, apiKey: e.AIRWALLEX_API_KEY, environment }) };
  return fxMemo.fn;
}

function exchangeConfig(e: Env): Services["exchange"] {
  const [minimum = "1", perTx = "5000", perUserDay = "20000", platformDay = "1000000"] = list(e.EXCHANGE_LIMITS);
  const origin = (e.ORIGINS ?? "https://maollar.com").split(",")[0]!.trim();
  return {
    // 只认 devnet；任何其他值（包括主网）都视为关闭
    network: e.EXCHANGE_NETWORK === "devnet" ? "devnet" : null,
    mint: e.MAO_MINT ?? null,
    programId: e.MAO_PROGRAM_ID ?? null,
    reserveAddress: e.MAO_RESERVE_ADDRESS ?? null,
    hotAddress: e.MAO_HOT_ADDRESS ?? null,
    limits: { minimum, perTx, perUserDay, platformDay },
    addressChangeDays: 7,
    freezeUrl: `${origin}/freeze`,
  };
}

/**
 * 平台物流报价：有 4PX 密钥就用实时报价。只有预览和本地开发环境在实时报价不可用时改用参考运价估算，
 * 页面上标"估算"；其他环境（生产）不用参考运价，报不出价就提示暂不能发货。
 */
let carriersCache: { key: string; quoter: Services["carriers"] } | null = null;
function carriersFor(e: Env): Services["carriers"] {
  // 每个 Worker 实例只建一次，这样 /health 能看到跨请求的报价状态
  const key = `${e.ENVIRONMENT}|${e.FOURPX_APP_KEY ?? ""}|${e.FOURPX_APP_SECRET ? "s" : ""}`;
  if (carriersCache?.key === key) return carriersCache.quoter;
  const live = e.FOURPX_APP_KEY && e.FOURPX_APP_SECRET ? cachedQuoter(fourPxQuoter({ appKey: e.FOURPX_APP_KEY, appSecret: e.FOURPX_APP_SECRET })) : null;
  const quoter = e.ENVIRONMENT === "preview" || e.ENVIRONMENT === "development" ? withReferenceRates(live) : live;
  carriersCache = { key, quoter };
  return quoter;
}

function services(env: unknown): Services {
  const e = env as Env;
  if (!e.AUTH_PEPPER) throw new Error("AUTH_PEPPER secret is not set");
  if (!e.FILES) throw new Error("FILES binding (R2) is not configured");
  return {
    mediaBaseUrl: e.MEDIA_BASE_URL ?? "https://media.maollar.com",
    fx: fxFor(e),
    displayRates: displayRatesFetcher({ oerAppId: e.OER_APP_ID }),
    mailer: e.EMAIL ? cloudflareMailer(e.EMAIL, { email: e.MAIL_FROM ?? "no-reply@maollar.com", name: "MaoMall 猫楽商城" }) : unconfiguredMailer,
    files: r2Store(e.FILES),
    carriers: carriersFor(e),
    // 预付余额：负责人确认合规前保持关闭（WALLET_ENABLED = "true" 才开放）
    features: { wallet: e.WALLET_ENABLED === "true" },
    stripe:
      e.STRIPE_SECRET_KEY && e.STRIPE_WEBHOOK_SECRET
        ? stripeClient({
            secretKey: e.STRIPE_SECRET_KEY,
            webhookSecret: e.STRIPE_WEBHOOK_SECRET,
            successUrl: e.CHECKOUT_SUCCESS_URL ?? "https://maollar.com/orders/{orderId}?paid=1",
            cancelUrl: e.CHECKOUT_CANCEL_URL ?? "https://maollar.com/orders/{orderId}",
          })
        : null,
    intake: {
      agentName: "猫楽商城整理助手 MaoMall intake AI",
      agentKey: e.INTAKE_AGENT_PUBLIC_KEY ?? null,
      extractor: e.GEMINI_API_KEY && e.GEMINI_MODEL ? geminiExtractor({ apiKey: e.GEMINI_API_KEY, model: e.GEMINI_MODEL }) : null,
    },
    exchange: exchangeConfig(e),
    treeHead: { keyId: e.TREE_HEAD_KEY_ID ?? null, publicKey: e.TREE_HEAD_PUBLIC_KEY ?? null },
    price: {
      enabled: e.PRICE_ENABLED === "true" && Boolean(e.MAO_MINT),
      fetch: e.MAO_MINT ? dexscreenerPrice({ mint: e.MAO_MINT }) : async () => null,
    },
    auth: {
      rpId: e.RP_ID ?? "maollar.com",
      rpName: "MaoMall 猫楽商城",
      origins: (e.ORIGINS ?? "https://maollar.com").split(",").map((s) => s.trim()),
      admins: parseAdmins(e.ADMINS),
      pepper: e.AUTH_PEPPER,
      sessionDays: 30,
      oidc: { google: list(e.GOOGLE_CLIENT_IDS), apple: list(e.APPLE_CLIENT_IDS) },
      // 买家端的 OAuth 同意页
      consentUrl: e.CONSENT_URL ?? `${(e.ORIGINS ?? "https://maollar.com").split(",")[0]!.trim()}/authorize`,
      adminPasskeyRequired: e.ADMIN_PASSKEY_REQUIRED === "true",
    },
  };
}

/**
 * 每个请求一个 postgres.js 客户端，请求结束后关闭（Workers 不允许跨请求复用连接；
 * 不关闭的话连接会一直挂到实例回收，并发一高就会把连接数占满）。
 */
type Sql = ReturnType<typeof postgres>;
const SQL = Symbol("sql");
type WithSql = Env & { [SQL]?: Sql };
const open = (e: Env) => {
  if (!e.DB) throw new Error("DB binding (Hyperdrive) is not configured");
  return postgres(e.DB.connectionString, { ...POSTGRES_JS_OPTIONS, max: 5 });
};
function db(env: unknown) {
  const e = env as WithSql;
  const sql = (e[SQL] ??= open(e));
  return fromPostgresJs(sql as never);
}

const app = createApp({ version: "1.0.0", operations: OPERATIONS, services, db });
type Ctx = { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void };

export default {
  async fetch(req: Request, env: Env, ctx: Ctx) {
    const e: WithSql = { ...env };
    try {
      return await app.fetch(req, e, ctx as never);
    } finally {
      const sql = e[SQL];
      if (sql) ctx.waitUntil(sql.end({ timeout: 5 }));
    }
  },
  /** 每日定时任务（wrangler.toml [triggers]）：按最新汇率和档位重算售价，只影响新订单 */
  async scheduled(_event: unknown, env: Env, ctx: Ctx) {
    const e: WithSql = { ...env };
    // 每个任务单独捕获错误：一个失败不影响后面的任务
    const job = async (name: string, run: () => Promise<unknown>) => {
      try {
        const r = await run();
        if (r !== undefined) console.log(JSON.stringify({ job: name, ...(r as object) }));
      } catch (err) {
        console.error(JSON.stringify({ job: name, error: (err as Error).message }));
      }
    };
    ctx.waitUntil(
      (async () => {
        await job("daily-reprice", () => repriceAll(db(e), domainKernel, fxFor(e), { kind: "system", id: "daily-reprice" }));
        await job("auto-confirm-delivery", async () => {
          const r = await autoConfirmDeliveries(db(e), domainKernel);
          return { checked: r.checked, confirmed: r.confirmed.length, failed: r.failed };
        });
        await job("refund-reconcile", async () => {
          const s = services(e);
          if (!s.stripe) return undefined;
          return reconcileRefunds(db(e), s.stripe, { notify: adminNotifier(s) });
        });
        // 每周结算日给管理员发"本周可结算"清单（负责人 2026-12-26 定：每周结算一次）
        if (new Date().getUTCDay() === SETTLEMENT_WEEKDAY) {
          await job("weekly-settlement", () => weeklySettlementDigest(db(e), adminNotifier(services(e))));
        }
        await job("oauth-cleanup", () => cleanupOAuth(db(e)));
        await job("warm-shipping-quotes", async () => {
          const carriers = carriersFor(e);
          if (!carriers) return undefined;
          return warmShippingQuotes(db(e), fxFor(e), carriers, { deadline: Date.now() + 10 * 60_000 });
        });
      })()
        .finally(() => e[SQL]?.end({ timeout: 5 })),
    );
  },
};
