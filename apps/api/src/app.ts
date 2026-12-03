import type { Db } from "@maollar/core";
import { authenticate as builtinAuthenticate } from "./auth/index.js";
import { Hono, type Context } from "hono";
import { ownerOf, saveFile } from "./files/service.js";
import { captureOrder, domainKernel, recordTopUp } from "@maollar/domain";
import { handleMcp } from "./protocol/mcp.js";
import { openApiDocument } from "./protocol/openapi.js";
import { ApiError, toErrorBody, type Caller, type OpContext, type Operation, type Services } from "./protocol/registry.js";
import { mountRest } from "./protocol/rest.js";

export const SOURCE_URL = "https://github.com/mdmoto/maollar";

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

  // 跨域：只允许配置的前端来源（买家端、供应商端、后台）；AI 等服务端调用不受影响
  app.use("*", async (c, next) => {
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

  app.get("/health", (c) => c.json({ status: "ok", version: deps.version, source: SOURCE_URL }));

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
      // 带了凭据但无效：明确拒绝，而不是当作匿名
      const { status, body } = toErrorBody(err);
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
      if (!["supplier", "partner", "admin", "agent"].includes(actor.kind)) throw new ApiError(403, "FORBIDDEN", "not allowed to upload");
      if (actor.kind === "agent" && !x.scopes?.includes("catalog.write")) throw new ApiError(403, "SCOPE_REQUIRED", "the mandate does not grant catalog.write");
      const mime = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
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
        const { rows } = await x.db().query("SELECT 1 FROM file_owners WHERE sha256 = $1 AND owner = $2", [sha, ownerOf(actor)]);
        if (!rows.length) throw new ApiError(404, "NOT_FOUND", "file not found");
      }
      const f = await x.services.files.get(sha);
      if (!f) throw new ApiError(404, "NOT_FOUND", "file not found");
      return new Response(f.body, { headers: { "content-type": f.mime, "content-length": String(f.bytes), "cache-control": "private, no-store", "x-content-type-options": "nosniff" } });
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
    const f = rows.length ? await x.services.files.get(sha) : null;
    if (!f) return c.json({ error: { code: "NOT_FOUND", message: "not found" } }, 404);
    return new Response(f.body, {
      headers: {
        "content-type": f.mime,
        "content-length": String(f.bytes),
        "cache-control": "public, max-age=31536000, immutable",
        etag: `"${sha}"`,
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
    try {
      const paid = await stripe.capturedAmounts(paymentIntentId);
      if (paid.kind === "topup" && paid.buyerRef) {
        const r = await recordTopUp(x.db(), domainKernel, { buyerRef: paid.buyerRef, provider: "stripe", providerRef: paymentIntentId, amountUsd: paid.amountUsd, providerFeeUsd: paid.feeUsd });
        return c.json({ received: true, ...r });
      }
      if (!paid.orderId) return c.json({ received: true, ignored: "no orderId" });
      const r = await captureOrder(x.db(), domainKernel, {
        orderId: paid.orderId,
        provider: "stripe",
        providerRef: paymentIntentId,
        amountUsd: paid.amountUsd,
        providerFeeUsd: paid.feeUsd,
        idempotencyKey: `pi:${paymentIntentId}`,
      });
      return c.json({ received: true, ...r });
    } catch (e) {
      const { status, body } = toErrorBody(e);
      // 临时错误（服务故障、并发冲突）返回 500 让 Stripe 重试；业务上不可能成功的（如订单不存在、重复付款）不重试，
      // 记录下来人工处理（docs/07 B19）
      const retry = status >= 500 || body.error.code === "CONCURRENCY_CONFLICT";
      console.error(JSON.stringify({ webhook: "stripe", event: event.id, ...body.error }));
      return c.json(body, retry ? 500 : 200);
    }
  });

  app.get("/v1/openapi.json", (c) => c.json(openApiDocument(deps.operations, new URL(c.req.url).origin, SOURCE_URL)));

  app.post("/mcp", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (body === null) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
    const reply = await handleMcp(body, deps.operations, ctx(c as never), { name: "maollar", version: deps.version });
    return reply === null ? c.body(null, 202) : c.json(reply);
  });
  app.get("/mcp", (c) => c.json({ error: { code: "METHOD_NOT_ALLOWED", message: "use POST for MCP requests" } }, 405));

  app.notFound((c) => c.json({ error: { code: "NOT_FOUND", message: "no such endpoint" } }, 404));
  return app;
}
