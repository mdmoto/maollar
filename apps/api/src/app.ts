import type { Db } from "@maollar/core";
import { authenticate as builtinAuthenticate } from "./auth/index.js";
import { Hono } from "hono";
import { handleMcp } from "./protocol/mcp.js";
import { openApiDocument } from "./protocol/openapi.js";
import { toErrorBody, type Caller, type OpContext, type Operation, type Services } from "./protocol/registry.js";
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
  mountRest(app, deps.operations, ctx as never);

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
