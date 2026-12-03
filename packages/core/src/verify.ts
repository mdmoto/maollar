import { formatAmount, parseAmount, inclusionProof, merkleRoot, consistencyProof, type Amount } from "@maollar/shared";
import { accountPolicy, acct, type AccountPolicy } from "./accounts.js";
import { eventLeafHash, type StoredEvent } from "./events.js";
import { loadEvents, loadTransfers } from "./kernel.js";
import { postTransfers, spendable, ZERO_BALANCE, type Balance, type LedgerStore, type Transfer } from "./ledger.js";
import { RULES, type GmvState, type RuleContext } from "./rules.js";
import type { Sql } from "./sql.js";

/** 内存账本：与数据库实现共用 postTransfers，用于从公开事件独立重算。 */
export class MemoryLedger implements LedgerStore {
  accounts = new Map<string, AccountPolicy & { code: string }>();
  balances = new Map<string, Balance>();
  transfers: Transfer[] = [];
  private byId = new Map<string, Transfer>();
  private resolved = new Set<string>();
  gmv: GmvState = { progress: 0n, deficit: 0n };
  events: StoredEvent[] = [];

  constructor() {
    // 与 packages/db/sql/0001 的创世数据一致
    this.accounts.set(acct.profit, { code: acct.profit, ...accountPolicy(acct.profit) });
    this.balances.set(acct.profit, { ...ZERO_BALANCE });
  }

  async account(code: string) {
    return this.accounts.get(code) ?? null;
  }
  async createAccount(code: string, p: AccountPolicy) {
    this.accounts.set(code, { code, ...p });
    this.balances.set(code, { ...ZERO_BALANCE });
  }
  async balance(code: string) {
    return { ...(this.balances.get(code) ?? ZERO_BALANCE) };
  }
  async setBalance(code: string, b: Balance) {
    this.balances.set(code, b);
  }
  async transfer(id: string) {
    return this.byId.get(id) ?? null;
  }
  async isResolved(id: string) {
    return this.resolved.has(id);
  }
  async insertTransfer(t: Transfer) {
    this.transfers.push(t);
    this.byId.set(t.id, t);
    if (t.pendingId && (t.kind === "post" || t.kind === "void")) this.resolved.add(t.pendingId);
  }

  context(): RuleContext {
    return {
      gmv: async () => ({ ...this.gmv }),
      orderEvents: async (orderId) => this.events.filter((e) => e.public.orderId === orderId),
      transfersByRef: async (ref) => this.transfers.filter((t) => t.ref === ref),
      isResolved: (id) => this.isResolved(id),
      balance: (code) => this.balance(code),
    };
  }

  /** 重放一条事件（与 commit 中的规则调用完全相同） */
  async apply(e: StoredEvent): Promise<Transfer[]> {
    const rule = RULES[e.type];
    let out: Transfer[] = [];
    if (rule) {
      const result = await rule.apply(e, rule.schema.parse(e.public), this.context());
      out = await postTransfers(this, e.seq, result.transfers);
      if (result.gmv) this.gmv = result.gmv;
    }
    this.events.push(e);
    return out;
  }
}

export type VerifyReport = {
  ok: boolean;
  treeSize: number;
  rootHash: string;
  problems: string[];
  totals: Record<string, { debits: string; credits: string }>;
  gmv: { progress: string; deficit: string };
};

const key = (t: Transfer) =>
  [t.id, t.seq, t.kind, t.pendingId ?? "", t.debit, t.credit, t.asset, formatAmount(t.amount), t.code, t.ref ?? ""].join("|");

/**
 * 全量审计：
 * 1. 序号连续、叶子哈希可由事件内容重算；
 * 2. 用记账规则从事件重放，得到的转账与库中转账逐条一致；
 * 3. 不变量：每种资产借贷相等、平台利润为 0、不可为负的账户没有为负、视图余额与重放一致。
 */
export async function verifyLog(db: Sql): Promise<VerifyReport> {
  const problems: string[] = [];
  const events = await loadEvents(db);
  const leaves: string[] = [];
  const mem = new MemoryLedger();

  for (const [i, e] of events.entries()) {
    if (e.seq !== i) problems.push(`seq gap: expected ${i}, found ${e.seq}`);
    const { leafHash, ...rest } = e;
    if ((await eventLeafHash(rest)) !== leafHash) problems.push(`leaf hash mismatch at seq ${e.seq}`);
    leaves.push(leafHash);
    try {
      await mem.apply(e);
    } catch (err) {
      problems.push(`replay failed at seq ${e.seq}: ${(err as Error).message}`);
    }
  }

  const stored = await loadTransfers(db);
  const a = stored.map(key);
  const b = mem.transfers.map(key);
  if (a.length !== b.length) problems.push(`transfer count differs: stored ${a.length}, replayed ${b.length}`);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      problems.push(`transfer ${i} differs:\n  stored   ${a[i]}\n  replayed ${b[i]}`);
      break;
    }
  }

  const totals: Record<string, { debits: Amount; credits: Amount }> = {};
  const { rows } = await db.query<Record<string, string>>(
    "SELECT b.*, a.asset, a.no_negative FROM ledger_balances b JOIN ledger_accounts a ON a.code = b.account",
  );
  for (const r of rows) {
    const bal: Balance = {
      debitsPending: toAmt(r.debits_pending),
      debitsPosted: toAmt(r.debits_posted),
      creditsPending: toAmt(r.credits_pending),
      creditsPosted: toAmt(r.credits_posted),
    };
    const asset = String(r.asset);
    totals[asset] ??= { debits: 0n, credits: 0n };
    totals[asset].debits += bal.debitsPosted;
    totals[asset].credits += bal.creditsPosted;
    const replayed = mem.balances.get(String(r.account)) ?? ZERO_BALANCE;
    if (
      replayed.debitsPending !== bal.debitsPending ||
      replayed.debitsPosted !== bal.debitsPosted ||
      replayed.creditsPending !== bal.creditsPending ||
      replayed.creditsPosted !== bal.creditsPosted
    ) {
      problems.push(`balance of ${r.account} differs from replay`);
    }
    if ((r.no_negative as unknown as boolean) && spendable(bal) < 0n) problems.push(`${r.account} is negative`);
    if (String(r.account) === acct.profit && (bal.debitsPosted !== 0n || bal.creditsPosted !== 0n || bal.debitsPending !== 0n || bal.creditsPending !== 0n)) {
      problems.push("platform profit is not zero");
    }
  }
  for (const [asset, t] of Object.entries(totals)) {
    if (t.debits !== t.credits) problems.push(`${asset} debits ${formatAmount(t.debits)} != credits ${formatAmount(t.credits)}`);
  }

  const g = await db.query<{ progress: string; deficit: string }>("SELECT progress, deficit FROM gmv_state WHERE id = 1");
  const gmv = g.rows[0];
  if (gmv && (toAmt(gmv.progress) !== mem.gmv.progress || toAmt(gmv.deficit) !== mem.gmv.deficit)) {
    problems.push("gmv_state differs from replay");
  }

  return {
    ok: problems.length === 0,
    treeSize: leaves.length,
    rootHash: await merkleRoot(leaves),
    problems,
    totals: Object.fromEntries(
      Object.entries(totals).map(([k, v]) => [k, { debits: formatAmount(v.debits), credits: formatAmount(v.credits) }]),
    ),
    gmv: { progress: formatAmount(mem.gmv.progress), deficit: formatAmount(mem.gmv.deficit) },
  };
}

const toAmt = (v: unknown): Amount => parseAmount(String(v));

// ---------- 透明日志查询（供 /v1/log/* 使用） ----------

async function leavesUpTo(db: Sql, treeSize: number): Promise<string[]> {
  const { rows } = await db.query<{ leaf_hash: string }>(
    "SELECT leaf_hash FROM events WHERE seq < $1 ORDER BY seq",
    [treeSize],
  );
  if (rows.length !== treeSize) throw new Error(`tree size ${treeSize} exceeds log size ${rows.length}`);
  return rows.map((r) => r.leaf_hash);
}

export async function logSize(db: Sql): Promise<number> {
  const { rows } = await db.query<{ next_seq: string | number }>("SELECT next_seq FROM log_state WHERE id = 1");
  return Number(rows[0]?.next_seq ?? 0);
}

export async function rootAt(db: Sql, treeSize: number) {
  return merkleRoot(await leavesUpTo(db, treeSize));
}

export async function proveInclusion(db: Sql, seq: number, treeSize: number) {
  const leaves = await leavesUpTo(db, treeSize);
  return { seq, treeSize, leafHash: leaves[seq]!, proof: await inclusionProof(leaves, seq), rootHash: await merkleRoot(leaves) };
}

export async function proveConsistency(db: Sql, oldSize: number, newSize: number) {
  const leaves = await leavesUpTo(db, newSize);
  return {
    oldSize,
    newSize,
    oldRoot: await merkleRoot(leaves.slice(0, oldSize)),
    newRoot: await merkleRoot(leaves),
    proof: await consistencyProof(leaves, oldSize),
  };
}
