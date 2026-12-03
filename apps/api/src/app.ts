import type { Db } from "@maollar/core";
import { Hono } from "hono";
import { handleMcp } from "./protocol/mcp.js";
import { openApiDocument } from "./protocol/openapi.js";
import type { Operation } from "./protocol/registry.js";
import { mountRest } from "./protocol/rest.js";

export const SOURCE_URL = "https://github.com/mdmoto/maollar";

export type AppDeps = {
  /** 每个请求获取数据库连接 */
  db(env: unknown): Db;
  operations: readonly Operation[];
  version: string;
};

/** 应用工厂：生产环境注入 Hyperdrive 连接，测试注入 PGlite */
export function createApp(deps: AppDeps) {
  const app = new Hono<{ Bindings: Record<string, unknown> }>();

  // AGPL-3.0 第 13 条：每个响应都指向源代码
  app.use("*", async (c, next) => {
    await next();
    c.header("Link", `<${SOURCE_URL}>; rel="source"`, { append: true });
  });

  app.get("/health", (c) => c.json({ status: "ok", version: deps.version, source: SOURCE_URL }));

  const ctx = (c: { env: unknown }) => ({ db: () => deps.db(c.env), actor: null });
  mountRest(app, deps.operations, ctx);

  app.get("/v1/openapi.json", (c) => c.json(openApiDocument(deps.operations, new URL(c.req.url).origin, SOURCE_URL)));

  app.post("/mcp", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (body === null) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
    const reply = await handleMcp(body, deps.operations, ctx(c), { name: "maollar", version: deps.version });
    return reply === null ? c.body(null, 202) : c.json(reply);
  });
  app.get("/mcp", (c) => c.json({ error: { code: "METHOD_NOT_ALLOWED", message: "use POST for MCP requests" } }, 405));

  app.notFound((c) => c.json({ error: { code: "NOT_FOUND", message: "no such endpoint" } }, 404));
  return app;
}
