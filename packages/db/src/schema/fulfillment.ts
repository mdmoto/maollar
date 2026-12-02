import { pgEnum, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { subOrders } from "./trade.js";
import { createdAt } from "./common.js";

export const shipments = pgTable("shipments", {
  id: uuid("id").primaryKey().defaultRandom(),
  subOrderId: uuid("sub_order_id").notNull().references(() => subOrders.id),
  carrier: text("carrier").notNull(),
  trackingNumber: text("tracking_number").notNull(),
  shippedAt: timestamp("shipped_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

/** 物流轨迹（只追加）。 */
export const shipmentEvents = pgTable("shipment_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  shipmentId: uuid("shipment_id").notNull().references(() => shipments.id),
  status: text("status").notNull(),
  location: text("location"),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

export const receiptMethod = pgEnum("receipt_method", ["buyer", "auto"]);

/** 确认收货：每个子订单只能一次，触发 Maocoin 解冻。 */
export const receiptConfirmations = pgTable("receipt_confirmations", {
  subOrderId: uuid("sub_order_id").primaryKey().references(() => subOrders.id),
  method: receiptMethod("method").notNull(),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }).notNull(),
});

export const afterSaleState = pgEnum("after_sale_state", ["opened", "supplier_accepted", "platform_ruled", "refunded", "rejected", "closed"]);

export const afterSaleCases = pgTable("after_sale_cases", {
  id: uuid("id").primaryKey().defaultRandom(),
  subOrderId: uuid("sub_order_id").notNull().references(() => subOrders.id),
  reason: text("reason").notNull(),
  createdAt: createdAt(),
});

/** 售后过程（只追加）。 */
export const afterSaleEvents = pgTable("after_sale_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  caseId: uuid("case_id").notNull().references(() => afterSaleCases.id),
  state: afterSaleState("state").notNull(),
  actor: text("actor").notNull(),
  note: text("note"),
  createdAt: createdAt(),
});
