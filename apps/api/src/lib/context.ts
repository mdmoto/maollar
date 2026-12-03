import type { Context, MiddlewareHandler } from "hono";
import { and, eq, gt, isNull } from "drizzle-orm";
import { accounts, auditLog, sessions, supplierMembers, suppliers } from "@maollar/db";
import type { Deps } from "../deps.js";
import { hashSecret } from "./crypto.js";
import { HttpError } from "./http.js";

export type Account = typeof accounts.$inferSelect;
export type Supplier = typeof suppliers.$inferSelect;

export type AppEnv = {
  Variables: {
    deps: Deps;
    account: Account | null;
    supplier: Supplier;
    supplierRole: "owner" | "operator";
  };
};

export type Ctx = Context<AppEnv>;

export const now = (c: Ctx) => (c.get("deps").now ?? (() => new Date()))();

/** 读取 Bearer 令牌，找到有效会话时把账号放进上下文；没有令牌不报错。 */
export const loadSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set("account", null);
  const header = c.req.header("authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
  if (token) {
    const { db } = c.get("deps");
    const rows = await db
      .select({ account: accounts })
      .from(sessions)
      .innerJoin(accounts, eq(accounts.id, sessions.accountId))
      .where(and(eq(sessions.tokenHash, await hashSecret(token)), isNull(sessions.revokedAt), gt(sessions.expiresAt, now(c))))
      .limit(1);
    if (rows[0]) c.set("account", rows[0].account);
  }
  await next();
};

export function requireAccount(c: Ctx): Account {
  const account = c.get("account");
  if (!account) throw new HttpError(401, "unauthenticated");
  return account;
}

export function requireKind(c: Ctx, ...kinds: Account["kind"][]): Account {
  const account = requireAccount(c);
  if (!kinds.includes(account.kind)) throw new HttpError(403, "forbidden");
  return account;
}

/** 当前账号所属的供应商（目前一个账号只属于一个供应商）。 */
export const requireSupplier: MiddlewareHandler<AppEnv> = async (c, next) => {
  const account = requireAccount(c);
  const { db } = c.get("deps");
  const rows = await db
    .select({ supplier: suppliers, role: supplierMembers.role })
    .from(supplierMembers)
    .innerJoin(suppliers, eq(suppliers.id, supplierMembers.supplierId))
    .where(eq(supplierMembers.accountId, account.id))
    .limit(1);
  const row = rows[0];
  if (!row) throw new HttpError(403, "not_a_supplier_member");
  c.set("supplier", row.supplier);
  c.set("supplierRole", row.role);
  await next();
};

export async function audit(
  c: Ctx,
  action: string,
  targetType: string,
  targetId: string,
  detail: Record<string, unknown> = {},
  db = c.get("deps").db,
) {
  await db.insert(auditLog).values({ actorId: c.get("account")?.id ?? null, action, targetType, targetId, detail });
}
