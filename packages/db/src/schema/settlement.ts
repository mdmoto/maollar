import { date, pgEnum, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { suppliers } from "./suppliers.js";
import { createdAt, currency, money, usd } from "./common.js";

export const settlementState = pgEnum("settlement_state", ["draft", "supplier_confirmed", "paid", "disputed"]);

/** 供应商结算批次：按周期汇总应付，扣除已结算后的退款。 */
export const settlementBatches = pgTable("settlement_batches", {
  id: uuid("id").primaryKey().defaultRandom(),
  supplierId: uuid("supplier_id").notNull().references(() => suppliers.id),
  periodStart: date("period_start").notNull(),
  periodEnd: date("period_end").notNull(),
  totalUsd: usd("total_usd").notNull(),
  payoutCurrency: currency("payout_currency").notNull(),
  payoutAmount: money("payout_amount"),
  fxSource: text("fx_source"),
  createdAt: createdAt(),
});

/** 结算状态变化与付款凭证（只追加）。 */
export const settlementEvents = pgTable("settlement_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  batchId: uuid("batch_id").notNull().references(() => settlementBatches.id),
  state: settlementState("state").notNull(),
  proofRef: text("proof_ref"),
  createdAt: createdAt(),
});
