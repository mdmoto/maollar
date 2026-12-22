import { jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * 物流商实时报价的缓存（运行状态，不是账本）：同一目的地、重量、尺寸 24 小时内不重复问物流商。
 * 4PX 一次报价要几秒，商品页靠它秒开。下单时的运费仍以当时算出的为准，写进订单事件。
 */
export const carrierQuotes = pgTable("carrier_quotes", {
  key: text("key").primaryKey(),
  routes: jsonb("routes").notNull(),
  quotedAt: timestamp("quoted_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});
