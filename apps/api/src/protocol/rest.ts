import type { Context, Hono } from "hono";
import { API_VERSION, ApiError, invoke, toErrorBody, type OpContext, type Operation } from "./registry.js";

/** 查询：GET /v1/{id}?参数；命令：POST /v1/{id}，JSON 请求体，必须带 Idempotency-Key */
export function mountRest<E extends object>(
  app: Hono<E>,
  ops: readonly Operation[],
  context: (c: Context<E>) => Omit<OpContext, "idempotencyKey" | "apiVersion">,
) {
  for (const op of ops) {
    const path = `/v1/${op.id}`;
    const run = async (c: Context<E>, input: unknown) => {
      try {
        const requested = c.req.header("Maollar-Version");
        if (requested && requested > API_VERSION) {
          throw new ApiError(400, "UNSUPPORTED_VERSION", `latest supported version is ${API_VERSION}`);
        }
        const out = await invoke(op, input, {
          ...context(c),
          idempotencyKey: c.req.header("Idempotency-Key") ?? null,
          apiVersion: requested ?? API_VERSION,
        });
        return c.json(out, 200, { "Maollar-Version": API_VERSION });
      } catch (err) {
        const { status, body } = toErrorBody(err);
        return c.json(body, status as 400, { "Maollar-Version": API_VERSION });
      }
    };
    if (op.kind === "query") {
      app.get(path, (c) => run(c, c.req.query()));
    } else {
      app.post(path, async (c) => run(c, await c.req.json().catch(() => undefined)));
    }
  }
}
