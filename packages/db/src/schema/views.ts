import { sql } from "drizzle-orm";
import { bigint, index, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * 视图表（读模型）：只由 packages/domain 的投影函数根据事件写入，可清空后重建。
 * 业务代码不得直接写这些表。
 */
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

export const suppliersView = pgTable(
  "suppliers_view",
  {
    id: text("id").primaryKey(),
    status: text("status").notNull(),
    invitedBy: text("invited_by"),
    companyName: text("company_name"),
    companyNameEn: text("company_name_en"),
    province: text("province"),
    city: text("city"),
    categories: jsonb("categories").notNull().default(sql`'[]'::jsonb`),
    description: text("description"),
    /** 公开的证件元数据（类型、哈希、大小），文件本身在私有存储 */
    documents: jsonb("documents").notNull().default(sql`'[]'::jsonb`),
    /** 每个字段的来源等级：ai_inferred / supplier_declared / evidence_backed */
    provenance: jsonb("provenance").notNull().default(sql`'{}'::jsonb`),
    /** 商家最近一次确认属实：{ contentHash, seq, at } */
    attestation: jsonb("attestation"),
    rejection: jsonb("rejection"),
    version: integer("version").notNull(),
    updatedSeq: bigint("updated_seq", { mode: "number" }).notNull(),
    approvedAt: ts("approved_at"),
  },
  (t) => [index("suppliers_view_status").on(t.status)],
);

/** 供应商联系人等个人数据（来自 event_private），可依法删除 */
export const supplierContacts = pgTable("supplier_contacts", {
  supplierId: text("supplier_id").primaryKey(),
  contact: jsonb("contact").notNull(),
  updatedSeq: bigint("updated_seq", { mode: "number" }).notNull(),
});

export const productsView = pgTable(
  "products_view",
  {
    id: text("id").primaryKey(),
    supplierId: text("supplier_id").notNull(),
    status: text("status").notNull(),
    title: jsonb("title").notNull(),
    category: text("category").notNull(),
    description: jsonb("description").notNull(),
    /** 图片、视频：哈希、类型、角色；AI 处理过的带 derivedFrom（原图哈希） */
    media: jsonb("media").notNull().default(sql`'[]'::jsonb`),
    /** 商家丢进来的原始素材（链接、文件、文字）的哈希 */
    sources: jsonb("sources").notNull().default(sql`'[]'::jsonb`),
    provenance: jsonb("provenance").notNull().default(sql`'{}'::jsonb`),
    attestation: jsonb("attestation"),
    rejection: jsonb("rejection"),
    version: integer("version").notNull(),
    updatedSeq: bigint("updated_seq", { mode: "number" }).notNull(),
    approvedAt: ts("approved_at"),
  },
  (t) => [
    index("products_view_status_category").on(t.status, t.category),
    index("products_view_supplier").on(t.supplierId),
  ],
);

export const skusView = pgTable(
  "skus_view",
  {
    id: text("id").primaryKey(),
    productId: text("product_id").notNull(),
    supplierId: text("supplier_id").notNull(),
    attributes: jsonb("attributes").notNull().default(sql`'{}'::jsonb`),
    facts: jsonb("facts").notNull().default(sql`'[]'::jsonb`),
    evidence: jsonb("evidence").notNull().default(sql`'[]'::jsonb`),
    /** 这个规格对应的图片（商品媒体的 mediaId），买家选规格时切换图片 */
    mediaIds: jsonb("media_ids").notNull().default(sql`'[]'::jsonb`),
    cost: jsonb("cost"),
    /** 最新价格版本（含完整拆分），历史版本在事件日志 */
    price: jsonb("price"),
    priceVersion: integer("price_version").notNull().default(0),
    updatedSeq: bigint("updated_seq", { mode: "number" }).notNull(),
  },
  (t) => [index("skus_view_product").on(t.productId)],
);
