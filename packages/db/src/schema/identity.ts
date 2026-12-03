import { pgEnum, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { createdAt, usd } from "./common.js";

/**
 * 账号类型。供应商权限不靠 kind，而是看 supplier_members 表；
 * partner = 负责招募供应商的合作伙伴，只能发邀请。
 */
export const accountKind = pgEnum("account_kind", ["buyer", "supplier_member", "admin", "partner"]);

export const accounts = pgTable("accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull().unique(),
  kind: accountKind("kind").notNull(),
  displayName: text("display_name"),
  locale: text("locale").notNull().default("en"),
  createdAt: createdAt(),
});

/** 买家给自己的 AI 的授权：范围、单笔上限、总预算、有效期，随时可撤销。 */
export const agentGrants = pgTable("agent_grants", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountId: uuid("account_id").notNull().references(() => accounts.id),
  label: text("label").notNull(),
  scopes: text("scopes").array().notNull(),
  perOrderLimitUsd: usd("per_order_limit_usd"),
  totalBudgetUsd: usd("total_budget_usd"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: createdAt(),
});
