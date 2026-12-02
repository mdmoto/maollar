import { pgEnum, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { orders } from "./trade.js";
import { createdAt, currency, money, usd } from "./common.js";

export const paymentEventKind = pgEnum("payment_event_kind", ["capture", "refund", "chargeback", "reversal"]);

/**
 * 支付事件（只追加）。Capture 为正，退款、拒付、冲正为负。
 * 支付时固定原币种金额和 USD 汇率，之后不再重算。
 */
export const paymentEvents = pgTable(
  "payment_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id").notNull().references(() => orders.id),
    provider: text("provider").notNull(),
    providerRef: text("provider_ref").notNull(),
    kind: paymentEventKind("kind").notNull(),
    currency: currency("currency").notNull(),
    amount: money("amount").notNull(),
    amountUsd: usd("amount_usd").notNull(),
    fxRate: text("fx_rate").notNull(),
    fxSource: text("fx_source").notNull(),
    feeUsd: usd("fee_usd").notNull().default("0"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("payment_events_provider_ref").on(t.provider, t.providerRef),
    /** 同一订单只能 Capture 一次 */
    uniqueIndex("payment_events_single_capture").on(t.orderId).where(sql`${t.kind} = 'capture'`),
  ],
);
