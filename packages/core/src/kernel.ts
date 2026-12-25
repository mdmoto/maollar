import { canonicalJson, formatAmount, parseAmount, type Json } from "@maollar/shared";
import type { AccountPolicy } from "./accounts.js";
import { KernelError } from "./errors.js";
import {
  eventLeafHash,
  normalizeTime,
  privateCommitment,
  randomSalt,
  rowToEvent,
  type Actor,
  type StoredEvent,
} from "./events.js";
import { postTransfers, ZERO_BALANCE, type Balance, type LedgerStore, type Transfer } from "./ledger.js";
import { RULES, type GmvState, type RuleContext } from "./rules.js";
import { RISK_EVENT_SCHEMAS } from "./risk.js";
import type { Db, Sql } from "./sql.js";
import type { ZodTypeAny } from "zod";

export type AppendInput = {
  streamType: string;
  streamId: string;
  /** 期望的当前版本：0 表示新对象；"any" 表示不检查（仅限系统事件） */
  expectedVersion: number | "any";
  type: string;
  schemaVersion?: number;
  public: { [key: string]: Json };
  /** 个人数据，只存承诺值；可依法删除 */
  private?: { [key: string]: Json };
  actor: Actor;
  causationId?: string;
  correlationId?: string;
  /**
   * checked：调用方已在事务外查过这个幂等键（没有记录才会走到这里），内核就不再查一遍；
   * 并发撞上同一个键时由唯一索引 events_idempotency 拦下，报 CONCURRENCY_CONFLICT，调用方重试即拿到第一次的结果
   */
  idempotency?: { scope: string; key: string; checked?: boolean };
  occurredAt?: string | Date;
  /**
   * 拿到全局序号锁之后、记账之前，在同一事务里执行的业务前置检查（不写入事件，重放时不执行）。
   * 用于必须读最新数据、且不能被并发写穿的检查，例如结算付款不能超过"已确认收货"的应付。抛错则整笔回滚。
   */
  guard?: (tx: Sql) => Promise<void>;
};

export type CommitResult = { event: StoredEvent; transfers: Transfer[]; duplicate: boolean };

const T = (r: Record<string, unknown>): Transfer => ({
  id: String(r.id),
  seq: Number(r.seq),
  kind: r.kind as Transfer["kind"],
  pendingId: (r.pending_id as string | null) ?? null,
  debit: String(r.debit),
  credit: String(r.credit),
  asset: String(r.asset),
  amount: parseAmount(String(r.amount)),
  code: String(r.code),
  ref: (r.ref as string | null) ?? null,
});

/** 数据库实现的账本存储；余额行在读取时加锁，事务结束释放。 */
export function sqlLedgerStore(tx: Sql): LedgerStore {
  return {
    async account(code) {
      const { rows } = await tx.query<{ code: string; asset: string; no_negative: boolean; locked: boolean }>(
        "SELECT code, asset, no_negative, locked FROM ledger_accounts WHERE code = $1",
        [code],
      );
      const r = rows[0];
      return r ? { code: r.code, asset: r.asset, noNegative: r.no_negative, locked: r.locked } : null;
    },
    async createAccount(code: string, p: AccountPolicy, seq: number) {
      await tx.query(
        "INSERT INTO ledger_accounts (code, asset, no_negative, locked, created_seq) VALUES ($1, $2, $3, $4, $5)",
        [code, p.asset, p.noNegative, p.locked, seq],
      );
      await tx.query("INSERT INTO ledger_balances (account) VALUES ($1)", [code]);
    },
    async balance(code) {
      const { rows } = await tx.query<Record<string, string>>(
        "SELECT debits_pending, debits_posted, credits_pending, credits_posted FROM ledger_balances WHERE account = $1 FOR UPDATE",
        [code],
      );
      const r = rows[0];
      if (!r) return { ...ZERO_BALANCE };
      return {
        debitsPending: parseAmount(String(r.debits_pending)),
        debitsPosted: parseAmount(String(r.debits_posted)),
        creditsPending: parseAmount(String(r.credits_pending)),
        creditsPosted: parseAmount(String(r.credits_posted)),
      };
    },
    async setBalance(code, b) {
      await tx.query(
        "UPDATE ledger_balances SET debits_pending = $2, debits_posted = $3, credits_pending = $4, credits_posted = $5 WHERE account = $1",
        [code, formatAmount(b.debitsPending), formatAmount(b.debitsPosted), formatAmount(b.creditsPending), formatAmount(b.creditsPosted)],
      );
    },
    async transfer(id) {
      const { rows } = await tx.query("SELECT * FROM ledger_transfers WHERE id = $1", [id]);
      return rows[0] ? T(rows[0]) : null;
    },
    async isResolved(pendingId) {
      const { rows } = await tx.query(
        "SELECT 1 FROM ledger_transfers WHERE pending_id = $1 AND kind IN ('post', 'void')",
        [pendingId],
      );
      return rows.length > 0;
    },
    async insertTransfer(t) {
      await tx.query(
        `INSERT INTO ledger_transfers (id, seq, kind, pending_id, debit, credit, asset, amount, code, ref)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [t.id, t.seq, t.kind, t.pendingId, t.debit, t.credit, t.asset, formatAmount(t.amount), t.code, t.ref],
      );
    },
  };
}

function sqlRuleContext(tx: Sql, store: LedgerStore): RuleContext {
  return {
    async gmv() {
      const { rows } = await tx.query<{ progress: string; deficit: string }>(
        "SELECT progress, deficit FROM gmv_state WHERE id = 1 FOR UPDATE",
      );
      const r = rows[0];
      if (!r) throw new Error("gmv_state is not initialised; run packages/db/sql");
      return { progress: parseAmount(String(r.progress)), deficit: parseAmount(String(r.deficit)) };
    },
    async orderEvents(orderId) {
      const { rows } = await tx.query("SELECT * FROM events WHERE public->>'orderId' = $1 ORDER BY seq", [orderId]);
      return rows.map(rowToEvent);
    },
    async transfersByRef(ref) {
      const { rows } = await tx.query("SELECT * FROM ledger_transfers WHERE ref = $1 ORDER BY seq, id", [ref]);
      return rows.map(T).sort((a, b) => a.seq - b.seq || idx(a.id) - idx(b.id));
    },
    isResolved: (id) => store.isResolved(id),
    balance: (code) => store.balance(code),
  };
}

const idx = (id: string) => Number(id.split(".")[1]);

function fingerprint(e: { type: string; streamType: string; streamId: string; public: { [key: string]: Json } }) {
  return canonicalJson({ type: e.type, streamType: e.streamType, streamId: e.streamId, public: e.public });
}

/**
 * 写入一条事件：同一事务内完成 序号分配 → 版本检查 → 记账规则 → 转账 → 视图更新 → 事件写入。
 * 任一步失败整体回滚，序号不会出现空洞。
 */
/** 视图投影：在写入事件的同一事务内更新视图表；必须只依赖事件内容，保证可重建 */
export type Projector = (tx: Sql, event: StoredEvent, privatePayload: { [key: string]: Json } | null) => Promise<void>;

export type KernelConfig = {
  /** 领域事件的结构（strict），未登记的事件类型只记录不校验 */
  schemas?: Record<string, ZodTypeAny>;
  projectors?: Record<string, Projector[]>;
  /** 可由事件重建的视图表，按依赖顺序（被引用的在前） */
  views?: readonly string[];
};

export type Kernel = {
  commit(db: Db, input: AppendInput): Promise<CommitResult>;
  /** 多条事件同一事务写入，要么全部成功，要么全部回滚 */
  commitBatch(db: Db, inputs: readonly AppendInput[]): Promise<CommitResult[]>;
  /** 清空视图并从第 0 条事件重放 */
  rebuildViews(db: Db): Promise<number>;
};

export function createKernel(config: KernelConfig = {}): Kernel {
  const run = async <T>(p: Promise<T>) => {
    try {
      return await p;
    } catch (err) {
      throw mapDbError(err);
    }
  };
  return {
    commit: (db, input) => run(db.transaction((tx) => appendInTx(tx, input, config))),
    commitBatch: (db, inputs) =>
      run(
        db.transaction(async (tx) => {
          const out: CommitResult[] = [];
          for (const input of inputs) out.push(await appendInTx(tx, input, config));
          return out;
        }),
      ),
    rebuildViews: (db) =>
      db.transaction(async (tx) => {
        for (const view of [...(config.views ?? [])].reverse()) await tx.query(`DELETE FROM ${view}`);
        const { rows } = await tx.query(
          "SELECT e.*, p.payload AS private_payload FROM events e LEFT JOIN event_private p ON p.seq = e.seq ORDER BY e.seq",
        );
        for (const r of rows) {
          const event = rowToEvent(r);
          const priv = r.private_payload ? (typeof r.private_payload === "string" ? JSON.parse(r.private_payload) : r.private_payload) : null;
          for (const project of config.projectors?.[event.type] ?? []) await project(tx, event, priv);
        }
        return rows.length;
      }),
  };
}

const defaultKernel = createKernel();

/** 只含内核规则的写入（资金事件、风控事件） */
export const commit = defaultKernel.commit;
export const commitBatch = defaultKernel.commitBatch;

/** 并发情况下由数据库约束兜底，统一转换为稳定错误码 */
function mapDbError(err: unknown): unknown {
  const e = err as { code?: string; constraint?: string; message?: string };
  if (e?.code !== "23505") return err;
  const name = e.constraint ?? e.message ?? "";
  if (name.includes("events_one_capture_per_order")) return new KernelError("ALREADY_CAPTURED", "order already captured");
  if (name.includes("events_stream_version")) return new KernelError("CONCURRENCY_CONFLICT", "stream was modified concurrently");
  if (name.includes("events_idempotency")) return new KernelError("CONCURRENCY_CONFLICT", "the same idempotency key is being processed");
  if (name.includes("resolve_once")) return new KernelError("PENDING_ALREADY_RESOLVED", "pending transfer already resolved");
  return err;
}

async function appendInTx(tx: Sql, input: AppendInput, config: KernelConfig): Promise<CommitResult> {
  const rule = RULES[input.type];
  const schema = rule?.schema ?? RISK_EVENT_SCHEMAS[input.type] ?? config.schemas?.[input.type];
  const payload = schema ? schema.safeParse(input.public) : null;
  if (payload && !payload.success) {
    throw new KernelError("INVALID_EVENT", `invalid ${input.type} payload`, { issues: payload.error.issues });
  }

  {
    if (input.idempotency && !input.idempotency.checked) {
      const { rows } = await tx.query(
        "SELECT * FROM events WHERE idempotency_scope = $1 AND idempotency_key = $2",
        [input.idempotency.scope, input.idempotency.key],
      );
      if (rows[0]) {
        const existing = rowToEvent(rows[0]);
        if (fingerprint(existing) !== fingerprint(input)) {
          throw new KernelError("IDEMPOTENCY_MISMATCH", "idempotency key reused with a different request");
        }
        const t = await tx.query("SELECT * FROM ledger_transfers WHERE seq = $1 ORDER BY id", [existing.seq]);
        return { event: existing, transfers: t.rows.map(T).sort((a, b) => idx(a.id) - idx(b.id)), duplicate: true };
      }
    }

    // 全局序号锁：保证 seq 连续，叶子下标与 seq 一一对应
    const { rows: s } = await tx.query<{ next_seq: string | number }>(
      "SELECT next_seq FROM log_state WHERE id = 1 FOR UPDATE",
    );
    if (!s[0]) throw new Error("log_state is not initialised; run packages/db/sql");
    const seq = Number(s[0].next_seq);
    if (input.guard) await input.guard(tx);

    const { rows: v } = await tx.query<{ version: number | string | null }>(
      "SELECT max(stream_version) AS version FROM events WHERE stream_type = $1 AND stream_id = $2",
      [input.streamType, input.streamId],
    );
    const current = Number(v[0]?.version ?? 0);
    if (input.expectedVersion !== "any" && input.expectedVersion !== current) {
      throw new KernelError("CONCURRENCY_CONFLICT", `stream ${input.streamType}/${input.streamId} is at version ${current}`, {
        expectedVersion: input.expectedVersion,
        currentVersion: current,
      });
    }

    let salt: string | null = null;
    let commitment: string | null = null;
    if (input.private) {
      salt = randomSalt();
      commitment = await privateCommitment(salt, input.private);
    }

    const base = {
      seq,
      streamType: input.streamType,
      streamId: input.streamId,
      streamVersion: current + 1,
      type: input.type,
      schemaVersion: input.schemaVersion ?? 1,
      public: input.public,
      privateCommitment: commitment,
      actor: input.actor,
      causationId: input.causationId ?? null,
      correlationId: input.correlationId ?? null,
      occurredAt: normalizeTime(input.occurredAt ?? new Date()),
    };
    const event: StoredEvent = { ...base, leafHash: await eventLeafHash(base) };

    // 规则在事件写入前求值，看到的是本事件之前的状态
    const store = sqlLedgerStore(tx);
    const result = rule && payload?.success ? await rule.apply(event, payload.data as never, sqlRuleContext(tx, store)) : null;

    await tx.query(
      `INSERT INTO events (seq, stream_type, stream_id, stream_version, type, schema_version, public,
         private_commitment, actor, causation_id, correlation_id, idempotency_scope, idempotency_key, occurred_at, leaf_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        seq,
        event.streamType,
        event.streamId,
        event.streamVersion,
        event.type,
        event.schemaVersion,
        JSON.stringify(event.public),
        event.privateCommitment,
        JSON.stringify(event.actor),
        event.causationId,
        event.correlationId,
        input.idempotency?.scope ?? null,
        input.idempotency?.key ?? null,
        event.occurredAt,
        event.leafHash,
      ],
    );
    if (input.private) {
      await tx.query("INSERT INTO event_private (seq, salt, payload) VALUES ($1, $2, $3)", [
        seq,
        salt,
        JSON.stringify(input.private),
      ]);
    }

    const transfers = result ? await postTransfers(store, seq, result.transfers) : [];
    if (result?.gmv) await saveGmv(tx, result.gmv, seq);
    for (const project of config.projectors?.[event.type] ?? []) await project(tx, event, input.private ?? null);

    await tx.query("UPDATE log_state SET next_seq = $1 WHERE id = 1", [seq + 1]);
    return { event, transfers, duplicate: false };
  }
}

async function saveGmv(tx: Sql, g: GmvState, seq: number) {
  await tx.query("UPDATE gmv_state SET progress = $1, deficit = $2, seq = $3 WHERE id = 1", [
    formatAmount(g.progress),
    formatAmount(g.deficit),
    seq,
  ]);
}

export async function readBalance(db: Sql, code: string): Promise<Balance> {
  const { rows } = await db.query<Record<string, string>>("SELECT * FROM ledger_balances WHERE account = $1", [code]);
  const r = rows[0];
  if (!r) return { ...ZERO_BALANCE };
  return {
    debitsPending: parseAmount(String(r.debits_pending)),
    debitsPosted: parseAmount(String(r.debits_posted)),
    creditsPending: parseAmount(String(r.credits_pending)),
    creditsPosted: parseAmount(String(r.credits_posted)),
  };
}

export async function loadEvents(db: Sql, fromSeq = 0, limit?: number): Promise<StoredEvent[]> {
  const { rows } = await db.query(
    `SELECT * FROM events WHERE seq >= $1 ORDER BY seq${limit ? " LIMIT " + Number(limit) : ""}`,
    [fromSeq],
  );
  return rows.map(rowToEvent);
}

export async function loadTransfers(db: Sql): Promise<Transfer[]> {
  const { rows } = await db.query("SELECT * FROM ledger_transfers");
  return rows.map(T).sort((a, b) => a.seq - b.seq || idx(a.id) - idx(b.id));
}
