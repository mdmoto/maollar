import {
  allocateFund,
  applyReversal,
  formatAmount,
  MAO_PER_TIER,
  parseAmount,
  SCALE,
  tierUpperBound,
  type Amount,
} from "@maollar/shared";
import { z } from "zod";
import { acct } from "./accounts.js";
import { KernelError } from "./errors.js";
import type { StoredEvent } from "./events.js";
import { posted, spendable, type Balance, type Transfer, type TransferSpec } from "./ledger.js";

/**
 * 记账规则（借鉴 Formance 的声明式记账）：每类资金事件一个规则，
 * 输入 = 事件 + 事件发生前的账本状态，输出 = 转账列表和新的 GMV 状态。
 * 规则只读状态、不写库，数据库提交和内存重放共用，任何人可以用公开事件重算出同样的转账。
 */

export type GmvState = { progress: Amount; deficit: Amount };

export interface RuleContext {
  gmv(): Promise<GmvState>;
  /** 同一订单此前的事件（按 seq） */
  orderEvents(orderId: string): Promise<StoredEvent[]>;
  /** ref 相同的全部转账（按 seq、下标） */
  transfersByRef(ref: string): Promise<Transfer[]>;
  isResolved(pendingId: string): Promise<boolean>;
  balance(code: string): Promise<Balance>;
}

export type RuleResult = { transfers: TransferSpec[]; gmv?: GmvState };

export type Rule<T = unknown> = {
  schema: z.ZodType<T>;
  apply(event: StoredEvent, payload: T, ctx: RuleContext): Promise<RuleResult>;
};

const FACTOR = 10n ** BigInt(SCALE);
const usd = z.string().regex(/^\d+(\.\d{1,8})?$/, "USD amount as a decimal string");
const ref = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const amt = (s: string) => parseAmount(s);
const sum = (xs: Amount[]) => xs.reduce((a, b) => a + b, 0n);
const min = (a: Amount, b: Amount) => (a < b ? a : b);

/** 按比例 a × num / den，向下取整到最小单位 */
const prorate = (a: Amount, num: Amount, den: Amount) => (a * num) / den;

/** 档位 n 每 1 USD 的 Maocoin 奖励 = 1 亿 / 档位宽度（白皮书测算表第 7 列） */
function reward(tier: number, amount: Amount): Amount {
  const width = tierUpperBound(tier) - tierUpperBound(tier - 1);
  return (amount * MAO_PER_TIER * FACTOR) / width;
}

const REFUND_TYPES = new Set(["PaymentRefunded", "ChargebackRecorded"]);

// ---------- PaymentCaptured ----------

export const paymentCaptured = z.object({
  orderId: ref,
  buyerRef: ref,
  provider: z.string().regex(/^[a-z0-9_-]{1,32}$/),
  /** 买家实付（USD，按支付时固定的汇率换算） */
  amountUsd: usd,
  /** 支付渠道实收手续费 */
  providerFeeUsd: usd,
  /** Eligible GMV：已核验商品销售额，不含运费、手续费 */
  eligibleUsd: usd,
  /** 应付各供应商的成本（含其承担的运费） */
  payables: z.array(z.object({ supplierId: ref, amountUsd: usd })).min(1),
  /** 支付时固定的原币种信息，之后不得重算 */
  source: z
    .object({
      currency: z.string().length(3),
      amount: z.string(),
      usdRate: z.string(),
      rateSource: z.string(),
      rateAt: z.string(),
    })
    .optional(),
});

const capture: Rule<z.infer<typeof paymentCaptured>> = {
  schema: paymentCaptured,
  async apply(_event, p, ctx) {
    const prior = await ctx.orderEvents(p.orderId);
    if (prior.some((e) => e.type === "PaymentCaptured")) {
      throw new KernelError("ALREADY_CAPTURED", `order ${p.orderId} already captured`);
    }
    const A = amt(p.amountUsd);
    const F = amt(p.providerFeeUsd);
    const E = amt(p.eligibleUsd);
    const payables = p.payables.map((x) => ({ account: acct.payable(x.supplierId), amount: amt(x.amountUsd) }));
    const payableTotal = sum(payables.map((x) => x.amount));
    if (A <= 0n) throw new KernelError("INVALID_EVENT", "amountUsd must be positive");
    if (E > A) throw new KernelError("INVALID_EVENT", "eligibleUsd cannot exceed amountUsd");
    if (payableTotal + F > A) throw new KernelError("INVALID_EVENT", "payables plus provider fee exceed amountUsd");

    const gmv = await ctx.gmv();
    const alloc = E > 0n ? allocateFund(formatAmount(gmv.progress), formatAmount(gmv.deficit), p.eligibleUsd) : null;
    const fundTotal = alloc ? amt(alloc.fundUsd) : 0n;
    const remainder = A - payableTotal - fundTotal - F;
    const clearing = acct.clearing(p.provider);
    const t: TransferSpec[] = [];
    const single = (debit: string, credit: string, amount: Amount, code: string, r = p.orderId) => {
      if (amount > 0n) t.push({ kind: "single", debit, credit, amount, code, ref: r });
    };

    single(acct.buyers, clearing, A, "capture");
    if (remainder < 0n) single(acct.sponsor, clearing, -remainder, "capture.subsidy");
    for (const x of payables) single(clearing, x.account, x.amount, "capture.payable");
    for (const s of alloc?.segments ?? []) single(clearing, acct.fund, amt(s.fundUsd), "capture.fund");
    single(clearing, acct.providerFees, F, "capture.fee");
    if (remainder > 0n) single(clearing, acct.ops, remainder, "capture.ops");

    // 新档位发行：每档 1 亿，只触发一次（数据库唯一索引兜底）
    const issued = new Map<number, Amount>();
    for (const n of alloc?.tiersReached ?? []) {
      const amount = MAO_PER_TIER * FACTOR;
      single(acct.mint, acct.pool(n), amount, "mao.issue", `tier:${n}`);
      issued.set(n, amount);
    }

    // 消费奖励：先冻结（pending），确认收货后解冻；不超过档位池余额
    const used = new Map<number, Amount>();
    for (const s of alloc?.segments ?? []) {
      const pool = acct.pool(s.tierIndex);
      const room =
        spendable(await ctx.balance(pool)) + (issued.get(s.tierIndex) ?? 0n) - (used.get(s.tierIndex) ?? 0n);
      const award = min(reward(s.tierIndex, amt(s.amountUsd)), room);
      if (award > 0n) {
        t.push({ kind: "pending", debit: pool, credit: acct.available(p.buyerRef), amount: award, code: "capture.reward", ref: p.orderId });
        used.set(s.tierIndex, (used.get(s.tierIndex) ?? 0n) + award);
      }
    }

    return {
      transfers: t,
      gmv: alloc ? { progress: amt(alloc.newProgressUsd), deficit: amt(alloc.newDeficitUsd) } : gmv,
    };
  },
};

// ---------- DeliveryConfirmed ----------

export const deliveryConfirmed = z.object({ orderId: ref });

const delivery: Rule<z.infer<typeof deliveryConfirmed>> = {
  schema: deliveryConfirmed,
  async apply(_event, p, ctx) {
    const prior = await ctx.orderEvents(p.orderId);
    const cap = prior.find((e) => e.type === "PaymentCaptured");
    if (!cap) throw new KernelError("NOT_CAPTURED", `order ${p.orderId} has no capture`);
    if (prior.some((e) => e.type === "DeliveryConfirmed")) {
      throw new KernelError("ALREADY_DELIVERED", `order ${p.orderId} already delivered`);
    }
    const buyerRef = String(cap.public.buyerRef);
    const t: TransferSpec[] = [];
    let released = 0n;
    for (const x of await openRewards(ctx, p.orderId)) {
      t.push({ kind: "post", pendingId: x.id, code: "delivery.release", ref: p.orderId });
      released += x.amount;
    }
    // 收货后退款形成的债务，由后续奖励优先偿还
    const owed = -posted(await ctx.balance(acct.debt(buyerRef)));
    const repay = min(owed > 0n ? owed : 0n, released);
    if (repay > 0n) {
      t.push({ kind: "single", debit: acct.available(buyerRef), credit: acct.debt(buyerRef), amount: repay, code: "debt.repay", ref: p.orderId });
    }
    return { transfers: t };
  },
};

async function openRewards(ctx: RuleContext, orderId: string) {
  const out: Transfer[] = [];
  for (const x of await ctx.transfersByRef(orderId)) {
    if (x.kind === "pending" && x.asset === "MAOCOIN" && !(await ctx.isResolved(x.id))) out.push(x);
  }
  return out;
}

// ---------- PaymentRefunded / ChargebackRecorded ----------

export const paymentReversed = z.object({
  orderId: ref,
  amountUsd: usd,
  reason: z.string().max(200).optional(),
});

const reversal: Rule<z.infer<typeof paymentReversed>> = {
  schema: paymentReversed,
  async apply(_event, p, ctx) {
    const prior = await ctx.orderEvents(p.orderId);
    const cap = prior.find((e) => e.type === "PaymentCaptured");
    if (!cap) throw new KernelError("NOT_CAPTURED", `order ${p.orderId} has no capture`);
    const c = paymentCaptured.parse(cap.public);
    const A = amt(c.amountUsd);
    const R = amt(p.amountUsd);
    const before = sum(prior.filter((e) => REFUND_TYPES.has(e.type)).map((e) => amt(String(e.public.amountUsd))));
    if (R <= 0n) throw new KernelError("INVALID_EVENT", "amountUsd must be positive");
    if (before + R > A) {
      throw new KernelError("REFUND_EXCEEDS_CAPTURE", "refunds would exceed the captured amount", {
        capturedUsd: c.amountUsd,
        refundedUsd: formatAmount(before),
      });
    }

    const all = await ctx.transfersByRef(p.orderId);
    const captured = all.filter((x) => x.seq === cap.seq);
    const clearing = acct.clearing(c.provider);
    const t: TransferSpec[] = [];
    const single = (debit: string, credit: string, amount: Amount, code: string) => {
      if (amount > 0n) t.push({ kind: "single", debit, credit, amount, code, ref: p.orderId });
    };

    // 资金来源按 Capture 时的分配比例退回；不足部分由经营预算、再由发起方补足
    let raised = 0n;
    for (const x of captured.filter((x) => x.code === "capture.payable")) {
      const share = prorate(x.amount, R, A);
      single(x.credit, clearing, share, "refund.payable");
      raised += share;
    }
    const fundShare = prorate(sum(captured.filter((x) => x.code === "capture.fund").map((x) => x.amount)), R, A);
    single(acct.fund, clearing, fundShare, "refund.fund");
    raised += fundShare;
    const need = R - raised;
    if (need > 0n) {
      const ops = spendable(await ctx.balance(acct.ops));
      const fromOps = min(ops > 0n ? ops : 0n, need);
      single(acct.ops, clearing, fromOps, "refund.ops");
      single(acct.sponsor, clearing, need - fromOps, "refund.subsidy");
    }
    single(clearing, acct.buyers, R, "refund");
    if (need < 0n) single(clearing, acct.ops, -need, "refund.ops");

    // GMV：进度不回滚，形成缺口
    const gmv = await ctx.gmv();
    const eligibleShare = prorate(amt(c.eligibleUsd), R, A);
    const nextGmv =
      eligibleShare > 0n ? { progress: gmv.progress, deficit: amt(applyReversal(formatAmount(gmv.deficit), formatAmount(eligibleShare)).newDeficitUsd) } : gmv;

    // Maocoin：收货前撤销冻结额并按剩余比例重新冻结；收货后从可用余额扣回，不足记为债务
    const rewards = captured.filter((x) => x.code === "capture.reward");
    const delivered = prior.some((e) => e.type === "DeliveryConfirmed");
    if (!delivered) {
      for (const x of await openRewards(ctx, p.orderId)) {
        t.push({ kind: "void", pendingId: x.id, code: "refund.void", ref: p.orderId });
      }
      for (const x of rewards) {
        const keep = prorate(x.amount, A - before - R, A);
        if (keep > 0n) t.push({ kind: "pending", debit: x.debit, credit: x.credit, amount: keep, code: "refund.rereserve", ref: p.orderId });
      }
    } else {
      const available = acct.available(c.buyerRef);
      let room = spendable(await ctx.balance(available));
      for (const x of rewards) {
        const claw = prorate(x.amount, R, A);
        const take = min(room > 0n ? room : 0n, claw);
        single(available, x.debit, take, "refund.clawback");
        single(acct.debt(c.buyerRef), x.debit, claw - take, "refund.debt");
        room -= take;
      }
    }
    return { transfers: t, gmv: nextGmv };
  },
};

// ---------- SettlementPaid ----------

export const settlementPaid = z.object({ supplierId: ref, batchId: ref, amountUsd: usd });

const settlement: Rule<z.infer<typeof settlementPaid>> = {
  schema: settlementPaid,
  async apply(_event, p, ctx) {
    const account = acct.payable(p.supplierId);
    const amount = amt(p.amountUsd);
    if (amount <= 0n) throw new KernelError("INVALID_EVENT", "amountUsd must be positive");
    if (spendable(await ctx.balance(account)) < amount) {
      throw new KernelError("INSUFFICIENT_BALANCE", `settlement exceeds payable for ${p.supplierId}`);
    }
    return { transfers: [{ kind: "single", debit: account, credit: acct.suppliersPaid, amount, code: "settlement", ref: p.batchId }] };
  },
};

// ---------- Maocoin 兑换为链上 MAO（两步：申请时预留，链上成功后确认，失败则取消） ----------

const mao = z.string().regex(/^\d+(\.\d{1,8})?$/, "MAOCOIN amount as a decimal string");
export const exchangeRequested = z.object({ exchangeId: ref, buyerRef: ref, amount: mao });
export const exchangeResolved = z.object({ exchangeId: ref, txSignature: z.string().max(128).optional(), reason: z.string().max(200).optional() });

const exchangeRequest: Rule<z.infer<typeof exchangeRequested>> = {
  schema: exchangeRequested,
  async apply(_event, p, ctx) {
    if ((await ctx.transfersByRef(p.exchangeId)).length > 0) {
      throw new KernelError("INVALID_EVENT", `exchange ${p.exchangeId} already exists`);
    }
    const amount = amt(p.amount);
    if (amount <= 0n) throw new KernelError("INVALID_EVENT", "amount must be positive");
    return {
      transfers: [{ kind: "pending", debit: acct.available(p.buyerRef), credit: acct.onchain, amount, code: "exchange", ref: p.exchangeId }],
    };
  },
};

const exchangeResolve = (kind: "post" | "void"): Rule<z.infer<typeof exchangeResolved>> => ({
  schema: exchangeResolved,
  async apply(_event, p, ctx) {
    const pending = (await ctx.transfersByRef(p.exchangeId)).find((x) => x.kind === "pending" && x.code === "exchange");
    if (!pending) throw new KernelError("PENDING_NOT_FOUND", `exchange ${p.exchangeId} not found`);
    return { transfers: [{ kind, pendingId: pending.id, code: kind === "post" ? "exchange.settled" : "exchange.failed", ref: p.exchangeId }] };
  },
});

/** 有记账规则的事件类型；其余事件类型只记录、不产生转账。 */
export const RULES: Record<string, Rule<any>> = {
  PaymentCaptured: capture,
  DeliveryConfirmed: delivery,
  PaymentRefunded: reversal,
  ChargebackRecorded: reversal,
  SettlementPaid: settlement,
  MaocoinExchangeRequested: exchangeRequest,
  MaocoinExchangeSettled: exchangeResolve("post"),
  MaocoinExchangeFailed: exchangeResolve("void"),
};
