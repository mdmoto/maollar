import { bigint, bigserial, integer, numeric, pgEnum, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { accounts } from "./identity.js";
import { chain, createdAt, usd } from "./common.js";

export const ledgerEntryType = pgEnum("ledger_entry_type", [
  "eligible_gmv",
  "gmv_deficit",
  "fund_reserve",
  "operating_budget",
  "platform_profit",
  "supplier_payable",
  "supplier_payout",
  "sponsor_subsidy",
]);

/**
 * 资金账本（只追加 + 哈希链）。金额带符号：退款写负数。
 * 每条记录指向产生它的业务事件（ref_type + ref_id）。
 */
export const ledgerEntries = pgTable("ledger_entries", {
  seq: bigserial("seq", { mode: "bigint" }).primaryKey(),
  entryType: ledgerEntryType("entry_type").notNull(),
  refType: text("ref_type").notNull(),
  refId: uuid("ref_id").notNull(),
  amountUsd: usd("amount_usd").notNull(),
  tierIndex: integer("tier_index"),
  prevHash: chain.prevHash(),
  hash: chain.hash(),
  createdAt: createdAt(),
});

export const maocoinEntryKind = pgEnum("maocoin_entry_kind", [
  "freeze",
  "release",
  "revoke_frozen",
  "clawback",
  "debt",
  "debt_repay",
  "exchange_lock",
  "exchange_settle",
  "exchange_unlock",
]);

/** Maocoin 账本（只追加 + 哈希链）。 */
export const maocoinEntries = pgTable("maocoin_entries", {
  seq: bigserial("seq", { mode: "bigint" }).primaryKey(),
  accountId: uuid("account_id").notNull().references(() => accounts.id),
  kind: maocoinEntryKind("kind").notNull(),
  amount: numeric("amount", { precision: 30, scale: 8 }).notNull(),
  refType: text("ref_type").notNull(),
  refId: uuid("ref_id").notNull(),
  prevHash: chain.prevHash(),
  hash: chain.hash(),
  createdAt: createdAt(),
});

/** MAO 发行档位：序号连续，每档最多触发一次（主键保证）。 */
export const issuanceTiers = pgTable("issuance_tiers", {
  tierIndex: integer("tier_index").primaryKey(),
  thresholdUsd: usd("threshold_usd").notNull(),
  amountMao: bigint("amount_mao", { mode: "bigint" }).notNull(),
  triggeredByLedgerSeq: bigint("triggered_by_ledger_seq", { mode: "bigint" }),
  txSignature: text("tx_signature"),
  triggeredAt: timestamp("triggered_at", { withTimezone: true }),
});

/** 链上锚定记录：两条哈希链的最新位置与根哈希。 */
export const anchors = pgTable("anchors", {
  seq: bigserial("seq", { mode: "bigint" }).primaryKey(),
  ledgerSeq: bigint("ledger_seq", { mode: "bigint" }).notNull(),
  maocoinSeq: bigint("maocoin_seq", { mode: "bigint" }).notNull(),
  rootHash: text("root_hash").notNull(),
  network: text("network").notNull(),
  txSignature: text("tx_signature").notNull(),
  createdAt: createdAt(),
});
