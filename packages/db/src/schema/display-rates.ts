import { jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * 展示用汇率的缓存（运行状态，不是账本）：买家端把美元价格折算成本地货币显示用，结账仍按美元收。
 * 只有一行（id = 'usd'），过期（6 小时）后由下一个请求刷新。
 */
export const displayRates = pgTable("display_rates", {
  id: text("id").primaryKey(),
  rates: jsonb("rates").notNull(),
  source: text("source").notNull(),
  ratesAt: timestamp("rates_at", { withTimezone: true, mode: "string" }).notNull(),
  fetchedAt: timestamp("fetched_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});
