import { boolean, integer, jsonb, numeric, pgEnum, pgTable, text, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";
import { suppliers } from "./suppliers.js";
import { createdAt } from "./common.js";

export const categories = pgTable("categories", {
  id: uuid("id").primaryKey().defaultRandom(),
  parentId: uuid("parent_id").references((): AnyPgColumn => categories.id),
  slug: text("slug").notNull().unique(),
  /** 多语言名称：{"en": "...", "zh": "...", "ja": "...", "th": "..."} */
  name: jsonb("name").notNull(),
});

/** 品类属性模板：决定一个品类的商品必须提供哪些事实。 */
export const attributeDefinitions = pgTable("attribute_definitions", {
  id: uuid("id").primaryKey().defaultRandom(),
  categoryId: uuid("category_id").notNull().references(() => categories.id),
  key: text("key").notNull(),
  valueType: text("value_type").notNull(),
  unit: text("unit"),
  required: boolean("required").notNull().default(false),
  evidenceRequired: boolean("evidence_required").notNull().default(false),
});

export const productStatus = pgEnum("product_status", ["draft", "in_review", "listed", "delisted", "rejected"]);

export const products = pgTable("products", {
  id: uuid("id").primaryKey().defaultRandom(),
  supplierId: uuid("supplier_id").notNull().references(() => suppliers.id),
  categoryId: uuid("category_id").references(() => categories.id),
  status: productStatus("status").notNull().default("draft"),
  title: jsonb("title").notNull(),
  description: jsonb("description").notNull().default({}),
  reviewNote: text("review_note"),
  createdAt: createdAt(),
});

export const skus = pgTable("skus", {
  id: uuid("id").primaryKey().defaultRandom(),
  productId: uuid("product_id").notNull().references(() => products.id),
  supplierSku: text("supplier_sku").notNull(),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
});

/** 证据文件：规格书、检测报告、认证证书、实拍图。 */
export const evidenceFiles = pgTable("evidence_files", {
  id: uuid("id").primaryKey().defaultRandom(),
  supplierId: uuid("supplier_id").notNull().references(() => suppliers.id),
  /** 关联的商品（实拍图、规格书等），资质类证据可为空 */
  productId: uuid("product_id").references((): AnyPgColumn => products.id),
  kind: text("kind").notNull(),
  contentType: text("content_type"),
  r2Key: text("r2_key").notNull(),
  sha256: text("sha256").notNull(),
  createdAt: createdAt(),
});

export const factProvenance = pgEnum("fact_provenance", ["supplier_declared", "evidence_backed", "ai_inferred"]);

/**
 * 商品事实：每个属性值都带来源等级和置信度。只追加，改动即新版本。
 * 对外只展示每个 SKU、每个属性的最新版本。
 */
export const factValues = pgTable("fact_values", {
  id: uuid("id").primaryKey().defaultRandom(),
  skuId: uuid("sku_id").notNull().references(() => skus.id),
  attributeKey: text("attribute_key").notNull(),
  value: jsonb("value").notNull(),
  provenance: factProvenance("provenance").notNull(),
  confidence: numeric("confidence", { precision: 4, scale: 3 }),
  evidenceId: uuid("evidence_id").references(() => evidenceFiles.id),
  version: integer("version").notNull(),
  createdAt: createdAt(),
});
