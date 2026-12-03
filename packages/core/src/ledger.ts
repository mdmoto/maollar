import { formatAmount, parseAmount, type Amount } from "@maollar/shared";
import { accountPolicy, type AccountPolicy } from "./accounts.js";
import { KernelError } from "./errors.js";

/**
 * 复式记账（借鉴 TigerBeetle）：每笔转账一借一贷、一个资产、正数金额；
 * pending 预留、post 确认、void 取消。余额 = 贷方 − 借方。
 * 同一份逻辑既用于数据库，也用于内存重放（verify.ts），保证重算结果一致。
 */
export type TransferKind = "single" | "pending" | "post" | "void";

export type TransferSpec =
  | { kind: "single" | "pending"; debit: string; credit: string; amount: Amount; code: string; ref?: string }
  | { kind: "post" | "void"; pendingId: string; code: string; ref?: string };

export type Transfer = {
  id: string;
  seq: number;
  kind: TransferKind;
  pendingId: string | null;
  debit: string;
  credit: string;
  asset: string;
  amount: Amount;
  code: string;
  ref: string | null;
};

export type Balance = { debitsPending: Amount; debitsPosted: Amount; creditsPending: Amount; creditsPosted: Amount };

export const ZERO_BALANCE: Balance = { debitsPending: 0n, debitsPosted: 0n, creditsPending: 0n, creditsPosted: 0n };

/** 已确认余额（贷 − 借） */
export const posted = (b: Balance) => b.creditsPosted - b.debitsPosted;
/** 可动用余额：已确认余额减去已预留的借方 */
export const spendable = (b: Balance) => b.creditsPosted - b.debitsPosted - b.debitsPending;

export interface LedgerStore {
  account(code: string): Promise<(AccountPolicy & { code: string }) | null>;
  createAccount(code: string, policy: AccountPolicy, seq: number): Promise<void>;
  /** 读余额（数据库实现会加行锁） */
  balance(code: string): Promise<Balance>;
  setBalance(code: string, balance: Balance): Promise<void>;
  transfer(id: string): Promise<Transfer | null>;
  isResolved(pendingId: string): Promise<boolean>;
  insertTransfer(t: Transfer): Promise<void>;
}

export async function postTransfers(store: LedgerStore, seq: number, specs: readonly TransferSpec[]): Promise<Transfer[]> {
  const out: Transfer[] = [];
  for (const [i, spec] of specs.entries()) {
    const id = `${seq}.${i}`;
    let t: Transfer;
    if ("pendingId" in spec) {
      const pending = await store.transfer(spec.pendingId);
      if (!pending || pending.kind !== "pending") {
        throw new KernelError("PENDING_NOT_FOUND", `pending transfer ${spec.pendingId} not found`);
      }
      if (await store.isResolved(spec.pendingId)) {
        throw new KernelError("PENDING_ALREADY_RESOLVED", `pending transfer ${spec.pendingId} already resolved`);
      }
      t = { ...pending, id, seq, kind: spec.kind, pendingId: spec.pendingId, code: spec.code, ref: spec.ref ?? pending.ref };
    } else {
      if (spec.amount <= 0n) throw new KernelError("LEDGER_INVALID", `transfer amount must be positive (${spec.code})`);
      if (spec.debit === spec.credit) throw new KernelError("LEDGER_INVALID", `debit equals credit (${spec.code})`);
      const asset = spec.debit.split(":")[0]!;
      if (spec.credit.split(":")[0] !== asset) throw new KernelError("LEDGER_INVALID", `asset mismatch (${spec.code})`);
      t = {
        id,
        seq,
        kind: spec.kind,
        pendingId: null,
        debit: spec.debit,
        credit: spec.credit,
        asset,
        amount: spec.amount,
        code: spec.code,
        ref: spec.ref ?? null,
      };
    }

    const debitAcct = await ensureAccount(store, t.debit, seq);
    const creditAcct = await ensureAccount(store, t.credit, seq);
    if (debitAcct.locked || creditAcct.locked) {
      throw new KernelError("ACCOUNT_LOCKED", `transfer ${t.code} touches a locked account`, { debit: t.debit, credit: t.credit });
    }

    const d = { ...(await store.balance(t.debit)) };
    const c = { ...(await store.balance(t.credit)) };
    switch (t.kind) {
      case "single":
        d.debitsPosted += t.amount;
        c.creditsPosted += t.amount;
        break;
      case "pending":
        d.debitsPending += t.amount;
        c.creditsPending += t.amount;
        break;
      case "post":
        d.debitsPending -= t.amount;
        c.creditsPending -= t.amount;
        d.debitsPosted += t.amount;
        c.creditsPosted += t.amount;
        break;
      case "void":
        d.debitsPending -= t.amount;
        c.creditsPending -= t.amount;
        break;
    }
    if (debitAcct.noNegative && spendable(d) < 0n) {
      throw new KernelError("INSUFFICIENT_BALANCE", `${t.debit} would go negative (${t.code})`, {
        account: t.debit,
        spendable: formatAmount(spendable(d) + t.amount),
        amount: formatAmount(t.amount),
      });
    }
    await store.insertTransfer(t);
    await store.setBalance(t.debit, d);
    await store.setBalance(t.credit, c);
    out.push(t);
  }
  return out;
}

async function ensureAccount(store: LedgerStore, code: string, seq: number) {
  const existing = await store.account(code);
  if (existing) return existing;
  const policy = accountPolicy(code);
  await store.createAccount(code, policy, seq);
  return { code, ...policy };
}

export const amountOf = (text: string) => parseAmount(String(text));
