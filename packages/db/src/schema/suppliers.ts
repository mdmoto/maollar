import { jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { accounts } from "./identity.js";
import { createdAt, currency } from "./common.js";

export const supplierStatus = pgEnum("supplier_status", ["invited", "pending_review", "approved", "suspended", "rejected"]);

/**
 * 供应商资料（profile）约定字段：
 * contactName, contactPhone, address, businessLicenseNo, mainCategories(string[]), website, shipFromCity
 */
export const suppliers = pgTable("suppliers", {
  id: uuid("id").primaryKey().defaultRandom(),
  legalName: text("legal_name").notNull(),
  country: text("country").notNull().default("CN"),
  status: supplierStatus("status").notNull().default("invited"),
  /** 邀请该供应商的合作伙伴账号 */
  invitedBy: uuid("invited_by").references(() => accounts.id),
  payoutCurrency: currency("payout_currency").notNull().default("CNY"),
  profile: jsonb("profile").notNull().default({}),
  reviewNote: text("review_note"),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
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

/** 供应商邀请：合作伙伴或管理员发出，链接里的令牌只存哈希，一次性使用。 */
export const supplierInvitations = pgTable("supplier_invitations", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull(),
  legalName: text("legal_name"),
  tokenHash: text("token_hash").notNull().unique(),
  invitedBy: uuid("invited_by").notNull().references(() => accounts.id),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  supplierId: uuid("supplier_id").references(() => suppliers.id),
  createdAt: createdAt(),
});
