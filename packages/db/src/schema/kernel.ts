import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * 内核表（docs/06-核心设计.md）。
 * 事实表：events、ledger_accounts、ledger_transfers、tree_heads，只能追加（sql/0001_kernel_guards.sql 的触发器兜底）。
 * 视图表：ledger_balances、gmv_state，可由事实表重建。
 * event_private 存放可删除的个人数据，事件里只留承诺值。
 */

const amount = (name: string) => numeric(name, { precision: 38, scale: 8 });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

/** 单行计数器：持有它的行锁即独占下一个序号，保证 seq 连续无空洞（Merkle 叶子下标）。 */
export const logState = pgTable(
  "log_state",
  {
    id: smallint("id").primaryKey().default(1),
    nextSeq: bigint("next_seq", { mode: "number" }).notNull().default(0),
  },
  (t) => [check("log_state_single_row", sql`${t.id} = 1`)],
);

export const events = pgTable(
  "events",
  {
    seq: bigint("seq", { mode: "number" }).primaryKey(),
    streamType: text("stream_type").notNull(),
    streamId: text("stream_id").notNull(),
    streamVersion: integer("stream_version").notNull(),
    type: text("type").notNull(),
    schemaVersion: smallint("schema_version").notNull().default(1),
    public: jsonb("public").notNull(),
    privateCommitment: text("private_commitment"),
    actor: jsonb("actor").notNull(),
    causationId: text("causation_id"),
    correlationId: text("correlation_id"),
    idempotencyScope: text("idempotency_scope"),
    idempotencyKey: text("idempotency_key"),
    occurredAt: ts("occurred_at").notNull(),
    recordedAt: ts("recorded_at").notNull().defaultNow(),
    leafHash: text("leaf_hash").notNull(),
  },
  (t) => [
    uniqueIndex("events_stream_version").on(t.streamType, t.streamId, t.streamVersion),
    uniqueIndex("events_idempotency").on(t.idempotencyScope, t.idempotencyKey),
    index("events_type").on(t.type),
    index("events_order").on(sql`(${t.public}->>'orderId')`),
    // 同一订单只能 Capture 一次
    uniqueIndex("events_one_capture_per_order")
      .on(sql`(${t.public}->>'orderId')`)
      .where(sql`${t.type} = 'PaymentCaptured'`),
    check("events_stream_version_positive", sql`${t.streamVersion} > 0`),
  ],
);

export const eventPrivate = pgTable("event_private", {
  seq: bigint("seq", { mode: "number" })
    .primaryKey()
    .references(() => events.seq),
  salt: text("salt").notNull(),
  payload: jsonb("payload").notNull(),
});

export const ledgerAccounts = pgTable(
  "ledger_accounts",
  {
    code: text("code").primaryKey(),
    asset: text("asset").notNull(),
    /** 借方合计不得超过贷方合计（余额不得为负） */
    noNegative: boolean("no_negative").notNull().default(false),
    /** 禁止任何转账，例如 USD:platform:profit */
    locked: boolean("locked").notNull().default(false),
    createdSeq: bigint("created_seq", { mode: "number" }).notNull(),
  },
  (t) => [check("ledger_accounts_asset_prefix", sql`split_part(${t.code}, ':', 1) = ${t.asset}`)],
);

export const ledgerTransfers = pgTable(
  "ledger_transfers",
  {
    id: text("id").primaryKey(),
    seq: bigint("seq", { mode: "number" })
      .notNull()
      .references(() => events.seq),
    kind: text("kind", { enum: ["single", "pending", "post", "void"] }).notNull(),
    pendingId: text("pending_id"),
    debit: text("debit")
      .notNull()
      .references(() => ledgerAccounts.code),
    credit: text("credit")
      .notNull()
      .references(() => ledgerAccounts.code),
    asset: text("asset").notNull(),
    amount: amount("amount").notNull(),
    code: text("code").notNull(),
    ref: text("ref"),
  },
  (t) => [
    index("ledger_transfers_seq").on(t.seq),
    index("ledger_transfers_ref").on(t.ref),
    // 一笔预留只能被确认或取消一次
    uniqueIndex("ledger_transfers_resolve_once").on(t.pendingId).where(sql`${t.kind} in ('post', 'void')`),
    // 每个发行档位最多触发一次
    uniqueIndex("ledger_transfers_issue_once").on(t.ref).where(sql`${t.code} = 'mao.issue'`),
    check("ledger_transfers_amount_positive", sql`${t.amount} > 0`),
    check("ledger_transfers_distinct_accounts", sql`${t.debit} <> ${t.credit}`),
    check(
      "ledger_transfers_pending_ref",
      sql`(${t.kind} in ('post', 'void')) = (${t.pendingId} is not null)`,
    ),
  ],
);

export const ledgerBalances = pgTable("ledger_balances", {
  account: text("account")
    .primaryKey()
    .references(() => ledgerAccounts.code),
  debitsPending: amount("debits_pending").notNull().default("0"),
  debitsPosted: amount("debits_posted").notNull().default("0"),
  creditsPending: amount("credits_pending").notNull().default("0"),
  creditsPosted: amount("credits_posted").notNull().default("0"),
});

export const gmvState = pgTable(
  "gmv_state",
  {
    id: smallint("id").primaryKey().default(1),
    progress: amount("progress").notNull().default("0"),
    deficit: amount("deficit").notNull().default("0"),
    seq: bigint("seq", { mode: "number" }),
  },
  (t) => [check("gmv_state_single_row", sql`${t.id} = 1`)],
);

export const treeHeads = pgTable("tree_heads", {
  treeSize: bigint("tree_size", { mode: "number" }).primaryKey(),
  rootHash: text("root_hash").notNull(),
  signedAt: ts("signed_at").notNull(),
  keyId: text("key_id").notNull(),
  signature: text("signature").notNull(),
});
