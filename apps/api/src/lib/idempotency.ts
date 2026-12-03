import { and, eq } from "drizzle-orm";
import { idempotencyKeys } from "@maollar/db";
import type { Ctx } from "./context.js";
import { HttpError } from "./http.js";

type Result = { status: 200 | 201; body: Record<string, unknown> };

/**
 * 写接口的幂等处理：请求头 Idempotency-Key（8–128 个字符）。
 * 同一账号、同一路由、同一键：第一次执行并保存结果，之后的重放直接返回保存的结果。
 */
export async function idempotent(c: Ctx, route: string, run: () => Promise<Result>) {
  const key = c.req.header("idempotency-key");
  if (!key || key.length < 8 || key.length > 128) throw new HttpError(400, "idempotency_key_required");
  const { db } = c.get("deps");
  const accountId = c.get("account")?.id ?? null;
  const match = and(
    accountId ? eq(idempotencyKeys.accountId, accountId) : undefined,
    eq(idempotencyKeys.key, key),
    eq(idempotencyKeys.route, route),
  );
  const [previous] = await db.select().from(idempotencyKeys).where(match).limit(1);
  if (previous) return c.json(previous.response as Record<string, unknown>, previous.status as 200 | 201);

  const result = await run();
  await db
    .insert(idempotencyKeys)
    .values({ accountId, key, route, status: result.status, response: result.body })
    .onConflictDoNothing();
  return c.json(result.body, result.status);
}
