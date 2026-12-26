import { limitsFor, overLimit } from "./ratelimit.js";
import type { Db } from "@maollar/core";
import { authenticate as builtinAuthenticate } from "./auth/index.js";
import { bodyLimit } from "hono/body-limit";
import { Hono, type Context } from "hono";
import { ownerOf, saveFile } from "./files/service.js";
import {
  authorizationServerMetadata,
  BUYER_MCP_PATH,
  exchangeToken,
  OAuthError,
  oauthScopes,
  protectedResourceMetadata,
  registerClient,
  startAuthorization,
} from "./auth/oauth.js";
import { handleMcp } from "./protocol/mcp.js";
import { adminNotifier } from "./payments/notify.js";
import { applyStripePayment } from "./payments/stripe-payments.js";
import { openApiDocument } from "./protocol/openapi.js";
import { ApiError, toErrorBody, type Caller, type OpContext, type Operation, type Services } from "./protocol/registry.js";
import { mountRest } from "./protocol/rest.js";

export const SOURCE_URL = "https://github.com/mdmoto/maollar";

/** RFC 9728：告诉 AI 客户端去哪里找授权服务器 */
function wwwAuthenticate(url: string, error?: string) {
  const u = new URL(url);
  const meta = `${u.origin}/.well-known/oauth-protected-resource${u.pathname.startsWith("/mcp") ? BUYER_MCP_PATH : ""}`;
  return `Bearer resource_metadata="${meta}"${error ? `, error="${error}"` : ""}`;
}

export type AppDeps = {
  /** 每个请求获取数据库连接 */
  db(env: unknown): Db;
  operations: readonly Operation[];
  version: string;
  services(env: unknown): Services;
  /** 识别调用方；默认使用内置认证（Bearer 会话 / RFC 9421 签名），测试可替换 */
  authenticate?(req: Request, env: unknown, db: () => Db): Promise<Caller | null>;
};

/** 应用工厂：生产环境注入 Hyperdrive 连接，测试注入 PGlite */
export function createApp(deps: AppDeps) {
  const app = new Hono<{ Bindings: Record<string, unknown>; Variables: { ctx: Omit<OpContext, "idempotencyKey" | "apiVersion"> } }>();

  // AGPL-3.0 第 13 条：每个响应都指向源代码
  app.use("*", async (c, next) => {
    await next();
    c.header("Link", `<${SOURCE_URL}>; rel="source"`, { append: true });
  });

  // 请求体上限：JSON 接口、MCP、OAuth 最多 1 MB（文件上传走 PUT /v1/files，按类型单独限制）
  const jsonLimit = bodyLimit({
    maxSize: 1024 * 1024,
    onError: (c) => c.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "request body is larger than 1 MB" } }, 413),
  });
  app.use("*", async (c, next) => (c.req.method === "POST" ? jsonLimit(c, next) : next()));

  // 安全响应头：接口主要返回 JSON；少数 HTML（OAuth 出错页）只允许内联样式，不允许脚本，也不能被嵌入别的网页
  app.use("*", async (c, next) => {
    await next();
    const set = (k: string, v: string) => {
      if (!c.res.headers.has(k)) c.header(k, v);
    };
    set("x-content-type-options", "nosniff");
    set("referrer-policy", "no-referrer");
    set("x-frame-options", "DENY");
    set("strict-transport-security", "max-age=31536000; includeSubDomains");
    const html = (c.res.headers.get("content-type") ?? "").startsWith("text/html");
    set(
      "content-security-policy",
      html ? "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" : "default-src 'none'; frame-ancestors 'none'; sandbox",
    );
  });

  // 跨域：一般接口只允许配置的前端来源（买家端、供应商端、后台）；
  // MCP 和 OAuth 的公开端点允许任何来源（浏览器里的 AI 客户端要用；这些端点不依赖 Cookie，没有跨站风险）
  app.use("*", async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (/^\/(\.well-known\/|oauth\/(register|token)$|mcp(\/|$))/.test(path)) {
      const cors = {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id, signature, signature-input, content-digest",
        "access-control-expose-headers": "www-authenticate, mcp-session-id, link",
        "access-control-max-age": "600",
      };
      if (c.req.method === "OPTIONS") return c.body(null, 204, cors);
      await next();
      for (const [k, v] of Object.entries(cors)) c.header(k, v);
      return;
    }
    const origin = c.req.header("origin");
    const allowed = origin && deps.services(c.env).auth.origins.includes(origin);
    if (c.req.method === "OPTIONS" && origin) {
      if (!allowed) return c.body(null, 403);
      return c.body(null, 204, {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
        "access-control-allow-headers": "authorization, content-type, idempotency-key, maollar-version",
        "access-control-max-age": "600",
        vary: "Origin",
      });
    }
    await next();
    if (allowed) {
      c.header("access-control-allow-origin", origin);
      c.header("access-control-expose-headers", "maollar-version, link");
      c.header("vary", "Origin", { append: true });
    }
  });

  app.get("/health", (c) => {
    // 平台物流报价的状态：是否接了实时报价、最近一次成功或出错（只在用了参考运价兜底时有）
    const shipping = (deps.services(c.env).carriers as { status?: unknown } | null)?.status;
    return c.json({ status: "ok", version: deps.version, source: SOURCE_URL, ...(shipping ? { shipping } : {}) });
  });

  // 每个请求只建一个数据库连接、只认证一次
  app.use("*", async (c, next) => {
    let db: Db | null = null;
    const getDb = () => (db ??= deps.db(c.env));
    const services = deps.services(c.env);
    let caller: Caller | null;
    try {
      caller = deps.authenticate
        ? await deps.authenticate(c.req.raw, c.env, getDb)
        : await builtinAuthenticate(c.req.raw, getDb(), services);
    } catch (err) {
      // 带了凭据但无效：明确拒绝，而不是当作匿名；MCP 客户端据 WWW-Authenticate 重新走 OAuth
      const { status, body } = toErrorBody(err);
      if (status === 401) c.header("WWW-Authenticate", wwwAuthenticate(c.req.url, body.error.code === "INVALID_TOKEN" ? "invalid_token" : undefined));
      return c.json(body, status as 401);
    }
    c.set("ctx", {
      db: getDb,
      services,
      actor: caller?.actor ?? null,
      scopes: caller?.scopes ?? null,
      session: caller?.session ?? null,
    });
    await next();
  });
  // 限流（见 ratelimit.ts）：登录后按账号，未登录按 IP；验证码、注册、搜索另有更严的按 IP 限制
  app.use("*", async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    const actor = c.get("ctx").actor;
    const checks = limitsFor(new URL(c.req.url).pathname, c.req.header("cf-connecting-ip"), actor ? `${actor.kind}:${actor.id}` : null);
    const hit = await overLimit(c.env, checks);
    if (hit) return c.json({ error: { code: "RATE_LIMITED", message: "too many requests; please wait a minute and try again" } }, 429, { "retry-after": "60" });
    await next();
  });
  const ctx = (c: { get(key: "ctx"): Omit<OpContext, "idempotencyKey" | "apiVersion"> }) => c.get("ctx");
  const fail = (c: Context, err: unknown) => {
    const { status, body } = toErrorBody(err);
    return c.json(body, status as 400);
  };

  // 上传：PUT /v1/files/{sha256}，请求体为文件原始字节，Content-Type 和 Content-Length 必填
  app.put("/v1/files/:sha256", async (c) => {
    const x = c.get("ctx");
    try {
      const actor = x.actor;
      if (!actor) throw new ApiError(401, "UNAUTHENTICATED", "authentication required");
      if (!["supplier", "partner", "admin", "agent", "buyer"].includes(actor.kind)) throw new ApiError(403, "FORBIDDEN", "not allowed to upload");
      if (actor.kind === "agent" && !x.scopes?.includes("catalog.write")) throw new ApiError(403, "SCOPE_REQUIRED", "the mandate does not grant catalog.write");
      const mime = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      // 买家只能传图片（售后申请的照片，docs/07 B40）
      if (actor.kind === "buyer" && !mime.startsWith("image/")) throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "buyers can upload photos only");
      const bytes = Number(c.req.header("content-length") ?? NaN);
      const body = c.req.raw.body ?? new Uint8Array();
      return c.json(await saveFile(x.db(), x.services.files, actor, c.req.param("sha256"), body, mime, bytes));
    } catch (err) {
      return fail(c, err);
    }
  });

  // 私有文件下载：仅文件归属的委托人和管理员
  app.get("/v1/files/:sha256", async (c) => {
    const x = c.get("ctx");
    try {
      const actor = x.actor;
      if (!actor) throw new ApiError(401, "UNAUTHENTICATED", "authentication required");
      const sha = c.req.param("sha256");
      if (actor.kind !== "admin") {
        const owner = ownerOf(actor);
        const { rows } = await x.db().query("SELECT 1 FROM file_owners WHERE sha256 = $1 AND owner = $2", [sha, owner]);
        // 商家可以看买家在自己订单售后申请里附的照片（docs/07 B40）
        const viaAfterSale =
          !rows.length && owner.startsWith("supplier:")
            ? (
                await x.db().query(
                  "SELECT 1 FROM orders_view o JOIN order_suppliers s ON s.order_id = o.id WHERE s.supplier_id = $2 AND o.after_sale->'photos' ? $1 LIMIT 1",
                  [sha, owner.slice(9)],
                )
              ).rows.length > 0
            : false;
        if (!rows.length && !viaAfterSale) throw new ApiError(404, "NOT_FOUND", "file not found");
      }
      const f = await x.services.files.get(sha);
      if (!f) throw new ApiError(404, "NOT_FOUND", "file not found");
      return new Response(f.body, {
        headers: {
          "content-type": f.mime,
          "content-length": String(f.bytes),
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
          // PDF 要在后台里直接预览，不加 sandbox（加了浏览器会拒绝显示）；其余类型沿用默认的 sandbox
          ...(f.mime === "application/pdf" ? { "content-security-policy": "default-src 'none'; frame-ancestors 'self'" } : {}),
        },
      });
    } catch (err) {
      return fail(c, err);
    }
  });

  // 公开媒体：只提供已上架商品的图片和视频；其他文件（证件、证据、素材）永远不公开
  app.get("/media/:sha256", async (c) => {
    const x = c.get("ctx");
    const sha = c.req.param("sha256");
    if (!/^[0-9a-f]{64}$/.test(sha)) return c.json({ error: { code: "NOT_FOUND", message: "not found" } }, 404);
    const { rows } = await x
      .db()
      .query("SELECT 1 FROM products_view WHERE status = 'approved' AND media @> jsonb_build_array(jsonb_build_object('sha256', $1::text)) LIMIT 1", [sha]);
    if (!rows.length) return c.json({ error: { code: "NOT_FOUND", message: "not found" } }, 404);
    // ?w=480 / ?w=1200：有商家上传的缩小版就给缩小版（docs/07 B10）；没有就给原图，但只缓存一小时，以后补了缩小版能换上
    const w = Number(c.req.query("w"));
    let serve = sha;
    let lasting = true;
    if (w === 480 || w === 1200) {
      const v = await x.db().query<{ variant_sha256: string }>("SELECT variant_sha256 FROM media_variants WHERE sha256 = $1 AND width = $2", [sha, w]);
      if (v.rows[0]) serve = v.rows[0].variant_sha256;
      else lasting = false;
    }
    const f = await x.services.files.get(serve);
    if (!f) return c.json({ error: { code: "NOT_FOUND", message: "not found" } }, 404);
    return new Response(f.body, {
      headers: {
        "content-type": f.mime,
        "content-length": String(f.bytes),
        "cache-control": lasting ? "public, max-age=31536000, immutable" : "public, max-age=3600",
        etag: `"${serve}"`,
        "x-content-type-options": "nosniff",
      },
    });
  });
  mountRest(app, deps.operations, ctx as never);

  // Stripe 收款通知：先验签，再记账；记账失败返回 500 让 Stripe 重试（同一笔付款幂等）
  app.post("/webhooks/stripe", async (c) => {
    const x = c.get("ctx");
    const stripe = x.services.stripe;
    if (!stripe) return c.json({ error: { code: "PAYMENTS_UNAVAILABLE", message: "payments are not configured" } }, 503);
    const payload = await c.req.text();
    let event: Awaited<ReturnType<typeof stripe.verifyWebhook>>;
    try {
      event = await stripe.verifyWebhook(payload, c.req.header("stripe-signature") ?? null);
    } catch (e) {
      return c.json({ error: { code: "INVALID_SIGNATURE", message: (e as Error).message } }, 400);
    }
    const obj = event.data.object;
    let paymentIntentId: string | null = null;
    if (event.type === "checkout.session.completed" && obj.payment_status === "paid") paymentIntentId = String(obj.payment_intent);
    if (event.type === "payment_intent.succeeded") paymentIntentId = String(obj.id);
    if (!paymentIntentId) return c.json({ received: true, ignored: event.type });
    const r = await applyStripePayment(x.db(), stripe, paymentIntentId, { id: event.id, type: event.type }, adminNotifier(x.services));
    if (r.ok) return c.json({ received: true, ...r });
    return c.json({ error: { code: r.code, message: r.message } }, r.retry ? 500 : 200);
  });

  app.get("/v1/openapi.json", (c) => c.json(openApiDocument(deps.operations, new URL(c.req.url).origin, SOURCE_URL)));

  // ---------- OAuth 2.1（MCP 授权规范）：ChatGPT、Claude 等 AI 助手经买家同意后替买家办事 ----------
  const origin = (c: Context) => new URL(c.req.url).origin;
  const scopesFor = (c: Context) => oauthScopes(deps.services(c.env).features.wallet);
  const prm = (c: Context) => c.json(protectedResourceMetadata(origin(c), scopesFor(c)));
  app.get("/.well-known/oauth-protected-resource", prm);
  app.get(`/.well-known/oauth-protected-resource${BUYER_MCP_PATH}`, prm);
  app.get("/.well-known/oauth-authorization-server", (c) => c.json(authorizationServerMetadata(origin(c), scopesFor(c))));
  const oauthFail = (c: Context, err: unknown) => {
    if (err instanceof OAuthError) return c.json({ error: err.error, error_description: err.description }, err.status as 400, { "cache-control": "no-store" });
    return fail(c, err);
  };
  app.post("/oauth/register", async (c) => {
    try {
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new OAuthError("invalid_client_metadata", "send the client metadata as JSON");
      return c.json(await registerClient(ctx(c as never).db(), body), 201);
    } catch (err) {
      return oauthFail(c, err);
    }
  });
  app.get("/oauth/authorize", async (c) => {
    const x = ctx(c as never);
    const r = await startAuthorization(x.db(), x.services.auth, origin(c), new URL(c.req.url).searchParams, scopesFor(c));
    if ("redirect" in r && r.redirect) return c.redirect(r.redirect, 302);
    const page = (r as { page: { status: number; message: string } }).page;
    const esc = page.message.replace(/[<>&"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
    return c.html(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><title>MaoMall sign-in</title><body style="font:16px system-ui;max-width:32rem;margin:3rem auto;padding:0 1rem"><h1>MaoMall 猫楽商城</h1><p>${esc}</p></body>`, page.status as 400);
  });
  app.post("/oauth/token", async (c) => {
    try {
      const type = c.req.header("content-type") ?? "";
      const p = type.includes("application/json")
        ? ((await c.req.json().catch(() => ({}))) as Record<string, string>)
        : (Object.fromEntries(new URLSearchParams(await c.req.text())) as Record<string, string>);
      return c.json(await exchangeToken(ctx(c as never).db(), p), 200, { "cache-control": "no-store", pragma: "no-cache" });
    } catch (err) {
      return oauthFail(c, err);
    }
  });

  // 买家的 AI 用的 MCP 地址：必须带凭据；没带就按规范回 401，让 AI 客户端发起 OAuth
  app.post(BUYER_MCP_PATH, async (c) => {
    const x = ctx(c as never);
    if (!x.actor) {
      c.header("WWW-Authenticate", wwwAuthenticate(c.req.url));
      return c.json({ error: { code: "UNAUTHENTICATED", message: "connect your MaoMall account first (OAuth)" } }, 401);
    }
    const body = await c.req.json().catch(() => null);
    if (body === null) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
    const reply = await handleMcp(body, deps.operations, x, { name: "maomall", version: deps.version });
    return reply === null ? c.body(null, 202) : c.json(reply);
  });
  app.get(BUYER_MCP_PATH, (c) => c.json({ error: { code: "METHOD_NOT_ALLOWED", message: "use POST for MCP requests" } }, 405));

  app.post("/mcp", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (body === null) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
    const reply = await handleMcp(body, deps.operations, ctx(c as never), { name: "maomall", version: deps.version });
    return reply === null ? c.body(null, 202) : c.json(reply);
  });
  app.get("/mcp", (c) => c.json({ error: { code: "METHOD_NOT_ALLOWED", message: "use POST for MCP requests" } }, 405));

  app.notFound((c) => c.json({ error: { code: "NOT_FOUND", message: "no such endpoint" } }, 404));
  return app;
}
