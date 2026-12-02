import { pgEnum, pgTable, primaryKey, text, uuid } from "drizzle-orm/pg-core";
import { accounts } from "./identity.js";
import { createdAt, currency } from "./common.js";

export const supplierStatus = pgEnum("supplier_status", ["invited", "pending_review", "approved", "suspended", "rejected"]);

export const suppliers = pgTable("suppliers", {
  id: uuid("id").primaryKey().defaultRandom(),
  legalName: text("legal_name").notNull(),
  country: text("country").notNull().default("CN"),
  status: supplierStatus("status").notNull().default("invited"),
  /** 邀请该供应商的合作伙伴账号 */
  invitedBy: uuid("invited_by").references(() => accounts.id),
  payoutCurrency: currency("payout_currency").notNull().default("CNY"),
  createdAt: createdAt(),
});

export const supplierMemberRole = pgEnum("supplier_member_role", ["owner", "operator"]);

export const supplierMembers = pgTable(
  "supplier_members",
  {
    supplierId: uuid("supplier_id").notNull().references(() => suppliers.id),
    accountId: uuid("account_id").notNull().references(() => accounts.id),
    role: supplierMemberRole("role").notNull(),
  },
  (t) => [primaryKey({ columns: [t.supplierId, t.accountId] })],
);

/** 资质文件（营业执照、认证证书等），文件本体在 R2，此处存哈希防篡改。 */
export const supplierDocuments = pgTable("supplier_documents", {
  id: uuid("id").primaryKey().defaultRandom(),
  supplierId: uuid("supplier_id").notNull().references(() => suppliers.id),
  kind: text("kind").notNull(),
  r2Key: text("r2_key").notNull(),
  sha256: text("sha256").notNull(),
  createdAt: createdAt(),
});
