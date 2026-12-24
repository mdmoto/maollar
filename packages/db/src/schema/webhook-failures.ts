import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * 付款通知（Stripe Webhook）处理失败的记录（运行状态，不是账本）。
 * "钱已收、订单没变成已付款"必须马上能发现：失败原因写在这里，后台订单页显示，并能手动向支付渠道核对后重新入账。
 * 同一个付款（payment_intent）只留一行，重试时累加次数；处理成功后填 resolved_at。
 */
export const webhookFailures = pgTable("webhook_failures", {
  paymentRef: text("payment_ref").primaryKey(),
  provider: text("provider").notNull(),
  eventId: text("event_id"),
  eventType: text("event_type"),
  orderId: text("order_id"),
  code: text("code").notNull(),
  message: text("message").notNull(),
  attempts: integer("attempts").notNull().default(1),
  firstAt: timestamp("first_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  lastAt: timestamp("last_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: "string" }),
});
