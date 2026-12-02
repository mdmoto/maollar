import { integer, pgEnum, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { accounts, agentGrants } from "./identity.js";
import { suppliers } from "./suppliers.js";
import { skus } from "./catalog.js";
import { priceVersions } from "./pricing.js";
import { createdAt, usd } from "./common.js";

export const orders = pgTable("orders", {
  id: uuid("id").primaryKey().defaultRandom(),
  buyerId: uuid("buyer_id").notNull().references(() => accounts.id),
  /** 由 AI 代为下单时记录使用的授权 */
  agentGrantId: uuid("agent_grant_id").references(() => agentGrants.id),
  shipToCountry: text("ship_to_country").notNull(),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  createdAt: createdAt(),
});

/** 按供应商拆分的子订单，供应商各自发货。 */
export const subOrders = pgTable("sub_orders", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: uuid("order_id").notNull().references(() => orders.id),
  supplierId: uuid("supplier_id").notNull().references(() => suppliers.id),
  createdAt: createdAt(),
});

export const orderItems = pgTable("order_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  subOrderId: uuid("sub_order_id").notNull().references(() => subOrders.id),
  skuId: uuid("sku_id").notNull().references(() => skus.id),
  /** 下单时锁定的价格版本，之后不随价格变化 */
  priceVersionId: uuid("price_version_id").notNull().references(() => priceVersions.id),
  quantity: integer("quantity").notNull(),
  unitPriceUsd: usd("unit_price_usd").notNull(),
});

export const subOrderState = pgEnum("sub_order_state", [
  "pending_payment",
  "paid",
  "shipped",
  "delivered",
  "received",
  "cancelled",
  "refunded",
  "partially_refunded",
]);

/** 子订单状态变化（只追加）；当前状态 = 最新一条。 */
export const subOrderEvents = pgTable("sub_order_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  subOrderId: uuid("sub_order_id").notNull().references(() => subOrders.id),
  state: subOrderState("state").notNull(),
  actor: text("actor").notNull(),
  note: text("note"),
  createdAt: createdAt(),
});
