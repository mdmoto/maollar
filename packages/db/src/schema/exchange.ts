import { bigint, boolean, index, integer, jsonb, numeric, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

/**
 * 兑换 Maocoin → MAO（docs/06 §13）。
 * - payout_addresses_view、exchanges_view、exchange_control_view：视图，由事件投影，可重建；
 * - buyer_security、action_codes、exchange_entries、wallet_nonces：运行状态（验证器、验证码、入口票据），只存哈希或密文；
 * - payout_attempts、chain_snapshots：签名服务的发送记录和对账快照，只能追加（sql/0002）。
 */
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

/** 收币地址：绑定一次后锁定；更换需等待生效时间 */
export const payoutAddressesView = pgTable("payout_addresses_view", {
  buyerRef: text("buyer_ref").primaryKey(),
  address: text("address").notNull(),
  wallet: text("wallet").notNull(),
  boundAt: ts("bound_at").notNull(),
  pendingAddress: text("pending_address"),
  pendingWallet: text("pending_wallet"),
  pendingEffectiveAt: ts("pending_effective_at"),
  updatedSeq: bigint("updated_seq", { mode: "number" }).notNull(),
});

export const exchangesView = pgTable(
  "exchanges_view",
  {
    exchangeId: text("exchange_id").primaryKey(),
    buyerRef: text("buyer_ref").notNull(),
    amount: numeric("amount", { precision: 38, scale: 8 }).notNull(),
    /** 申请时固定的收币地址（来自私密部分） */
    address: text("address").notNull(),
    /** requested | settled | failed */
    status: text("status").notNull(),
    requestedAt: ts("requested_at").notNull(),
    resolvedAt: ts("resolved_at"),
    txSignature: text("tx_signature"),
    reason: text("reason"),
    updatedSeq: bigint("updated_seq", { mode: "number" }).notNull(),
  },
  (t) => [index("exchanges_buyer").on(t.buyerRef, t.requestedAt), index("exchanges_status").on(t.status, t.requestedAt)],
);

/** 兑换总开关（暂停、恢复都写进公开日志） */
export const exchangeControlView = pgTable("exchange_control_view", {
  id: integer("id").primaryKey(),
  paused: boolean("paused").notNull(),
  reason: text("reason"),
  changedAt: ts("changed_at").notNull(),
  changedBy: text("changed_by").notNull(),
  updatedSeq: bigint("updated_seq", { mode: "number" }).notNull(),
});

export const buyerSecurity = pgTable("buyer_security", {
  buyerRef: text("buyer_ref").primaryKey(),
  /** 身份验证器密钥，AES-GCM 密文 */
  totpSecret: text("totp_secret"),
  /** 开通中、尚未确认的密钥 */
  totpPending: text("totp_pending"),
  totpEnabledAt: ts("totp_enabled_at"),
  /** 最近一次用过的时间步，防止同一个码重复使用 */
  totpLastStep: bigint("totp_last_step", { mode: "number" }),
  totpFailures: integer("totp_failures").notNull().default(0),
  totpLockedUntil: ts("totp_locked_until"),
  /** 防钓鱼码：平台发出的邮件都带上 */
  antiPhishing: text("anti_phishing"),
  /** 冷静期：到期前不能兑换（重置验证器、修改邮箱后） */
  holdUntil: ts("hold_until"),
  holdReason: text("hold_reason"),
  /** 用户通过邮件里的链接冻结了兑换；解冻需联系平台 */
  frozenAt: ts("frozen_at"),
  updatedAt: ts("updated_at").notNull(),
});

/** 邮箱验证码（绑定到具体操作和参数摘要）以及冻结链接令牌 */
export const actionCodes = pgTable(
  "action_codes",
  {
    id: text("id").primaryKey(),
    buyerRef: text("buyer_ref").notNull(),
    action: text("action").notNull(),
    digest: text("digest").notNull(),
    codeHash: text("code_hash").notNull(),
    attempts: integer("attempts").notNull().default(0),
    createdAt: ts("created_at").notNull(),
    expiresAt: ts("expires_at").notNull(),
    consumedAt: ts("consumed_at"),
  },
  (t) => [index("action_codes_buyer").on(t.buyerRef, t.action, t.createdAt), index("action_codes_hash").on(t.codeHash)],
);

/** 兑换入口：商城里点"兑换"得到的一次性票据（ticket），换成短期入口令牌（entry） */
export const exchangeEntries = pgTable("exchange_entries", {
  tokenHash: text("token_hash").primaryKey(),
  buyerRef: text("buyer_ref").notNull(),
  kind: text("kind").notNull(),
  createdAt: ts("created_at").notNull(),
  expiresAt: ts("expires_at").notNull(),
  consumedAt: ts("consumed_at"),
});

/** 绑定钱包时签名用的一次性随机数 */
export const walletNonces = pgTable("wallet_nonces", {
  nonce: text("nonce").primaryKey(),
  buyerRef: text("buyer_ref").notNull(),
  expiresAt: ts("expires_at").notNull(),
});

/** 签名服务的发送记录：交易签名在广播前写入，重试前先查链上状态，保证同一笔不发两次（链上程序的序号再兜一层底） */
export const payoutAttempts = pgTable(
  "payout_attempts",
  {
    exchangeId: text("exchange_id").notNull(),
    attempt: integer("attempt").notNull(),
    signature: text("signature").notNull(),
    lastValidBlockHeight: bigint("last_valid_block_height", { mode: "number" }).notNull(),
    address: text("address").notNull(),
    amount: numeric("amount", { precision: 38, scale: 8 }).notNull(),
    createdAt: ts("created_at").notNull(),
    /** 链上程序的兑换序号（programs/maollar-protocol `exchange`）；改用链上程序之前的记录为空 */
    seq: bigint("seq", { mode: "number" }),
  },
  (t) => [primaryKey({ columns: [t.exchangeId, t.attempt] }), index("payout_attempts_signature").on(t.signature)],
);

/** 对账快照：链上余额与账本比对的结果，公开展示 */
export const chainSnapshots = pgTable("chain_snapshots", {
  id: text("id").primaryKey(),
  at: ts("at").notNull(),
  network: text("network").notNull(),
  mint: text("mint").notNull(),
  mintSupply: numeric("mint_supply", { precision: 38, scale: 8 }).notNull(),
  reserveBalance: numeric("reserve_balance", { precision: 38, scale: 8 }).notNull(),
  hotBalance: numeric("hot_balance", { precision: 38, scale: 8 }).notNull(),
  ledgerOnchain: numeric("ledger_onchain", { precision: 38, scale: 8 }).notNull(),
  ok: boolean("ok").notNull(),
  detail: jsonb("detail").notNull(),
});

/** 树头锚定（docs/03 审计）：签名树头的根哈希写进 Solana 的 Memo 交易；视图由 TreeHeadAnchored 事件投影 */
export const anchorsView = pgTable("anchors_view", {
  network: text("network").notNull(),
  treeSize: bigint("tree_size", { mode: "number" }).notNull(),
  rootHash: text("root_hash").notNull(),
  txSignature: text("tx_signature").notNull(),
  anchoredAt: ts("anchored_at").notNull(),
  updatedSeq: bigint("updated_seq", { mode: "number" }).notNull(),
}, (t) => [primaryKey({ columns: [t.network, t.treeSize] })]);

/** 锚定交易的发送记录：签名在广播前写入，只能追加 */
export const anchorAttempts = pgTable(
  "anchor_attempts",
  {
    network: text("network").notNull(),
    treeSize: bigint("tree_size", { mode: "number" }).notNull(),
    attempt: integer("attempt").notNull(),
    signature: text("signature").notNull(),
    lastValidBlockHeight: bigint("last_valid_block_height", { mode: "number" }).notNull(),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.network, t.treeSize, t.attempt] })],
);

/** 没有通行密钥的买家申请移除身份验证器：由管理员人工审核（docs/07 A31） */
export const totpResetReviews = pgTable(
  "totp_reset_reviews",
  {
    id: text("id").primaryKey(),
    buyerRef: text("buyer_ref").notNull(),
    /** pending | approved | rejected */
    status: text("status").notNull(),
    requestedAt: ts("requested_at").notNull(),
    decidedAt: ts("decided_at"),
    decidedBy: text("decided_by"),
    note: text("note"),
  },
  (t) => [index("totp_reset_reviews_status").on(t.status, t.requestedAt), index("totp_reset_reviews_buyer").on(t.buyerRef)],
);
