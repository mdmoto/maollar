import { integer, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { check } from "drizzle-orm/pg-core";
import { skus } from "./catalog.js";
import { accounts } from "./identity.js";
import { chain, createdAt, currency, money, usd } from "./common.js";

/** 供应商成本记录（只追加）。 */
export const costRecords = pgTable("cost_records", {
  id: uuid("id").primaryKey().defaultRandom(),
  skuId: uuid("sku_id").notNull().references(() => skus.id),
  currency: currency("currency").notNull(),
  unitCost: money("unit_cost").notNull(),
  recordedBy: uuid("recorded_by").notNull().references(() => accounts.id),
  createdAt: createdAt(),
});

/**
 * 零利润价格版本（只追加 + 哈希链）。
 * 售价 = 成本(USD) + 费用 + 基金拨备 + 经营预算；平台利润恒为 0，由约束保证。
 */
export const priceVersions = pgTable(
  "price_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    skuId: uuid("sku_id").notNull().references(() => skus.id),
    version: integer("version").notNull(),
    costRecordId: uuid("cost_record_id").notNull().references(() => costRecords.id),
    costUsd: usd("cost_usd").notNull(),
    fxSource: text("fx_source").notNull(),
    /** 各项费用明细：{"payment_fee": "...", "logistics": "..."} */
    fees: jsonb("fees").notNull(),
    fundRateBps: integer("fund_rate_bps").notNull(),
    operatingRateBps: integer("operating_rate_bps").notNull(),
    platformProfitUsd: usd("platform_profit_usd").notNull().default("0"),
    priceUsd: usd("price_usd").notNull(),
    prevHash: chain.prevHash(),
    hash: chain.hash(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("price_versions_sku_version").on(t.skuId, t.version),
    check("price_versions_zero_profit", sql`${t.platformProfitUsd} = 0`),
  ],
);
