import {
  allocateFund,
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

/** 应付明细：USD 直接记；CNY 按原价记，amountUsd 为折算美元 */
function payableItem<K extends z.ZodRawShape>(key: K) {
  return z
    .object({ ...key, amountUsd: usd, currency: z.enum(["USD", "CNY"]).optional(), amount: usd.optional() })
    .strict()
    .refine((x) => {
      const y = x as { currency?: string; amount?: string };
      return (y.currency ?? "USD") === "USD" || y.amount !== undefined;
    }, "amount is required for CNY payables");
}

type Payee = { account: (currency: "USD" | "CNY") => string; amountUsd: string; currency?: "USD" | "CNY" | undefined; amount?: string | undefined };

/** 所有收款方（供应商、物流商），统一处理 */
function payees(c: { payables: { supplierId: string; amountUsd: string; currency?: "USD" | "CNY" | undefined; amount?: string | undefined }[]; carrierPayables?: { carrier: string; amountUsd: string; currency?: "USD" | "CNY" | undefined; amount?: string | undefined }[] | undefined }): Payee[] {
  return [
    ...c.payables.map((x) => ({ ...x, account: (cur: "USD" | "CNY") => acct.payable(x.supplierId, cur) })),
    ...(c.carrierPayables ?? []).map((x) => ({ ...x, account: (cur: "USD" | "CNY") => acct.carrierPayable(x.carrier, cur) })),
  ];
}

export const paymentCaptured = z.object({
  orderId: ref,
  buyerRef: ref,
  provider: z.string().regex(/^[a-z0-9_-]{1,32}$/),
  /** 支付渠道的付款编号（如 Stripe PaymentIntent），用于退款和对账 */
  providerRef: z.string().max(100).optional(),
  /** 买家实付（USD，按支付时固定的汇率换算） */
  amountUsd: usd,
  /** 支付渠道实收手续费 */
  providerFeeUsd: usd,
  /** Eligible GMV：已核验商品销售额，不含运费、手续费 */
  eligibleUsd: usd,
  /**
   * 应付各供应商的成本（含其承担的运费）。人民币报价的商家按人民币原价记应付（负责人 2026-12-03 确定），
   * amountUsd 为按价格版本汇率折算的美元，用于本次分配；汇率在结算前的波动由经营预算吸收。
   */
  payables: z.array(payableItem({ supplierId: ref })).min(1),
  /** 平台统一物流的运费应付（例如 4PX），与供应商应付同样处理 */
  carrierPayables: z.array(payableItem({ carrier: z.string().regex(/^[a-z0-9]{2,20}$/) })).optional(),
  /** 支付时固定的原币种信息，之后不得重算 */
  source: z
    .object({
      currency: z.string().length(3),
      amount: z.string(),
      usdRate: z.string(),
      rateSource: z.string(),
      rateAt: z.string(),
    })
    .strict()
    .optional(),
}).strict();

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
    const all = payees(p);
    const payableTotal = sum(all.map((x) => amt(x.amountUsd)));
    if (p.provider === "wallet" && F > 0n) throw new KernelError("INVALID_EVENT", "wallet payments have no provider fee");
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

    // 余额支付从买家预付余额扣（余额不足时被拒绝），其余从外部收款
    single(p.provider === "wallet" ? acct.wallet(p.buyerRef) : acct.buyers, clearing, A, "capture");
    if (remainder < 0n) single(acct.sponsor, clearing, -remainder, "capture.subsidy");
    for (const x of all) {
      if ((x.currency ?? "USD") === "USD") {
        single(clearing, x.account("USD"), amt(x.amountUsd), "capture.payable");
      } else {
        // 美元进入汇率敞口，人民币应付按原价记账
        single(clearing, acct.fxUsd, amt(x.amountUsd), "capture.payable.fx");
        single(acct.fxCny, x.account("CNY"), amt(x.amount!), "capture.payable.cny");
      }
    }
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

export const deliveryConfirmed = z.object({ orderId: ref }).strict();

const delivery: Rule<z.infer<typeof deliveryConfirmed>> = {
  schema: deliveryConfirmed,
  async apply(_event, p, ctx) {
    const prior = await ctx.orderEvents(p.orderId);
    if (!prior.some((e) => e.type === "PaymentCaptured")) {
      throw new KernelError("NOT_CAPTURED", `order ${p.orderId} has no capture`);
    }
    if (prior.some((e) => e.type === "DeliveryConfirmed")) {
      throw new KernelError("ALREADY_DELIVERED", `order ${p.orderId} already delivered`);
    }
    const t: TransferSpec[] = [];
    for (const x of await openRewards(ctx, p.orderId)) {
      t.push({ kind: "post", pendingId: x.id, code: "delivery.release", ref: p.orderId });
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

/**
 * 退款惩罚规则（负责人 2026-12-03 确定）：
 * - 有交易就收款：基金和经营预算在 Capture 时分得的部分（约 15%）不退回；退款不形成 GMV 缺口，不影响发行进度。
 * - 平台判定责任方，这 15% 由责任方全额承担：
 *   buyer    买家责任：买家拿回退款额减去这 15%；
 *   supplier 商家责任：买家全额退款，15% 从商家应付款中扣；
 *   platform 平台责任：买家全额退款，15% 由经营预算承担。
 * - 商家承诺无条件退款的，买家责任按商家责任处理。
 * - 支付渠道不退的手续费由经营预算承担，不足部分由发起方补贴。
 * - Maocoin 奖励照发，不扣回；整单退完且未确认收货的，冻结的奖励在退款时解冻。
 */
export const paymentReversed = z.object({
  orderId: ref,
  /** 退款对应的订单金额（按 Capture 的比例拆分） */
  amountUsd: usd,
  liability: z.enum(["buyer", "supplier", "platform"]),
  /** 商家承诺无条件退款 */
  unconditionalPromise: z.boolean().optional(),
  /** 责任商家；订单只有一个商家时可省略 */
  supplierId: ref.optional(),
  reason: z.string().max(200).optional(),
}).strict();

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
    const payer = p.liability === "buyer" && p.unconditionalPromise ? "supplier" : p.liability;
    let liableSupplier: string | null = null;
    if (payer === "supplier") {
      const ids = [...new Set(c.payables.map((x) => x.supplierId))];
      liableSupplier = p.supplierId ?? (ids.length === 1 ? ids[0]! : null);
      if (!liableSupplier || !ids.includes(liableSupplier)) {
        throw new KernelError("INVALID_EVENT", "supplierId of the liable supplier is required and must be on the order");
      }
    }

    const captured = (await ctx.transfersByRef(p.orderId)).filter((x) => x.seq === cap.seq);
    const share = (code: string) => prorate(sum(captured.filter((x) => x.code === code).map((x) => x.amount)), R, A);
    /** 基金与经营预算在本次退款额中的份额，即约 15% */
    const retained = share("capture.fund") + share("capture.ops");
    // 退给买家的钱按整分（支付渠道只能退到分），不足一分的零头留在经营预算
    const CENT = 1_000_000n;
    const toBuyer = ((payer === "buyer" ? R - retained : R) / CENT) * CENT;

    const clearing = acct.clearing(c.provider);
    const t: TransferSpec[] = [];
    const single = (debit: string, credit: string, amount: Amount, code: string) => {
      if (amount > 0n) t.push({ kind: "single", debit, credit, amount, code, ref: p.orderId });
    };

    let raised = 0n;
    const t2 = (debit: string, credit: string, amount: Amount, code: string) => single(debit, credit, amount, code);
    for (const x of payees(c)) {
      const usdShare = prorate(amt(x.amountUsd), R, A);
      if ((x.currency ?? "USD") === "USD") {
        t2(x.account("USD"), clearing, usdShare, "refund.payable");
      } else {
        t2(x.account("CNY"), acct.fxCny, prorate(amt(x.amount!), R, A), "refund.payable.cny");
        t2(acct.fxUsd, clearing, usdShare, "refund.payable.fx");
      }
      raised += usdShare;
    }
    if (liableSupplier) {
      const owed = c.payables.find((x) => x.supplierId === liableSupplier)!;
      if ((owed.currency ?? "USD") === "USD") {
        t2(acct.payable(liableSupplier), clearing, retained, "refund.penalty");
      } else {
        // 罚金按该笔应付的折算汇率从人民币应付中扣，对应的美元从敞口释放
        const penaltyCny = (retained * amt(owed.amount!)) / amt(owed.amountUsd);
        t2(acct.payable(liableSupplier, "CNY"), acct.fxCny, penaltyCny, "refund.penalty.cny");
        t2(acct.fxUsd, clearing, retained, "refund.penalty.fx");
      }
      raised += retained;
    }
    // 其余（不退的手续费、平台责任时的 15%、取整差额）由经营预算承担，不足由发起方补贴
    const need = toBuyer - raised;
    if (need > 0n) {
      const ops = spendable(await ctx.balance(acct.ops));
      const fromOps = min(ops > 0n ? ops : 0n, need);
      single(acct.ops, clearing, fromOps, "refund.ops");
      single(acct.sponsor, clearing, need - fromOps, "refund.subsidy");
    }
    // 余额支付的订单退回余额，其余原路退回
    single(clearing, c.provider === "wallet" ? acct.wallet(c.buyerRef) : acct.buyers, toBuyer, "refund");
    if (need < 0n) single(clearing, acct.ops, -need, "refund.ops");

    // 整单退完且未收货：冻结的奖励直接解冻（奖励照发）
    if (before + R === A && !prior.some((e) => e.type === "DeliveryConfirmed")) {
      for (const x of await openRewards(ctx, p.orderId)) {
        t.push({ kind: "post", pendingId: x.id, code: "refund.release", ref: p.orderId });
      }
    }
    return { transfers: t };
  },
};

// ---------- SettlementPaid ----------

/**
 * 给供应商结算。
 * - USD：应付 → 已付。
 * - CNY（经 Airwallex 换汇付款）：人民币应付 → 已付；买入的人民币平掉敞口；卖出的美元 usdSpent 从敞口支出。
 *   这笔人民币当初预留的美元按敞口的平均成本计算，与实际花费的差额（汇率波动）计入经营预算。
 */
export const settlementPaid = z
  .object({
    /** 收款方：供应商或物流商，二选一 */
    supplierId: ref.optional(),
    carrier: z.string().regex(/^[a-z0-9]{2,20}$/).optional(),
    batchId: ref,
    currency: z.enum(["USD", "CNY"]),
    amount: usd,
    /** currency = CNY 时必填：实际卖出的美元 */
    usdSpent: usd.optional(),
    provider: z.string().max(32).optional(),
  })
  .strict()
  .refine((x) => x.currency === "USD" || x.usdSpent !== undefined, "usdSpent is required for CNY settlements")
  .refine((x) => Boolean(x.supplierId) !== Boolean(x.carrier), "exactly one of supplierId or carrier");

const settlement: Rule<z.infer<typeof settlementPaid>> = {
  schema: settlementPaid,
  async apply(_event, p, ctx) {
    const account = p.supplierId ? acct.payable(p.supplierId, p.currency) : acct.carrierPayable(p.carrier!, p.currency);
    const amount = amt(p.amount);
    if (amount <= 0n) throw new KernelError("INVALID_EVENT", "amount must be positive");
    if (spendable(await ctx.balance(account)) < amount) {
      throw new KernelError("INSUFFICIENT_BALANCE", `settlement exceeds payable for ${p.supplierId ?? p.carrier}`);
    }
    const t: TransferSpec[] = [];
    const single = (debit: string, credit: string, a: Amount, code: string) => {
      if (a > 0n) t.push({ kind: "single", debit, credit, amount: a, code, ref: p.batchId });
    };
    if (p.currency === "USD") {
      single(account, acct.suppliersPaid, amount, "settlement");
      return { transfers: t };
    }
    const usdSpent = amt(p.usdSpent!);
    const usdPos = posted(await ctx.balance(acct.fxUsd));
    const cnyShort = -posted(await ctx.balance(acct.fxCny));
    const earmarked = cnyShort > 0n ? (amount * usdPos) / cnyShort : usdSpent;
    single(account, acct.suppliersPaidCny, amount, "settlement");
    single(acct.cnyBought, acct.fxCny, amount, "settlement.fx.buy");
    single(acct.fxUsd, acct.usdSold, usdSpent, "settlement.fx.sell");
    if (earmarked > usdSpent) single(acct.fxUsd, acct.ops, earmarked - usdSpent, "settlement.fx.gain");
    if (earmarked < usdSpent) single(acct.ops, acct.fxUsd, usdSpent - earmarked, "settlement.fx.loss");
    return { transfers: t };
  },
};

// ---------- Maocoin 兑换为链上 MAO（两步：申请时预留，链上成功后确认，失败则取消） ----------

const mao = z.string().regex(/^\d+(\.\d{1,8})?$/, "MAOCOIN amount as a decimal string");
export const exchangeRequested = z.object({ exchangeId: ref, buyerRef: ref, amount: mao }).strict();
export const exchangeResolved = z.object({ exchangeId: ref, txSignature: z.string().max(128).optional(), reason: z.string().max(200).optional() }).strict();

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

// ---------- 预付余额（功能默认关闭，负责人确认合规后开放） ----------

/** 充值：外部收款进入买家余额；渠道手续费由经营预算承担（余额支付订单时没有手续费，经营预算由此补回） */
export const walletToppedUp = z
  .object({
    buyerRef: ref,
    provider: z.string().regex(/^[a-z0-9_-]{1,32}$/),
    providerRef: z.string().max(100).optional(),
    amountUsd: usd,
    providerFeeUsd: usd,
  })
  .strict();

const walletTopUp: Rule<z.infer<typeof walletToppedUp>> = {
  schema: walletToppedUp,
  async apply(_event, p) {
    const A = amt(p.amountUsd);
    const F = amt(p.providerFeeUsd);
    if (A <= 0n) throw new KernelError("INVALID_EVENT", "amountUsd must be positive");
    const clearing = acct.clearing(p.provider);
    const t: TransferSpec[] = [{ kind: "single", debit: acct.buyers, credit: clearing, amount: A, code: "wallet.topup", ref: p.buyerRef }];
    t.push({ kind: "single", debit: clearing, credit: acct.wallet(p.buyerRef), amount: A, code: "wallet.credit", ref: p.buyerRef });
    if (F > 0n) {
      t.push({ kind: "single", debit: acct.ops, credit: clearing, amount: F, code: "wallet.topup.fee", ref: p.buyerRef });
      t.push({ kind: "single", debit: clearing, credit: acct.providerFees, amount: F, code: "wallet.topup.fee", ref: p.buyerRef });
    }
    return { transfers: t };
  },
};

/** 提现：余额原路退还给买家（不得超过余额） */
export const walletWithdrawn = z
  .object({ buyerRef: ref, provider: z.string().regex(/^[a-z0-9_-]{1,32}$/), providerRef: z.string().max(100).optional(), amountUsd: usd })
  .strict();

const walletWithdraw: Rule<z.infer<typeof walletWithdrawn>> = {
  schema: walletWithdrawn,
  async apply(_event, p) {
    const A = amt(p.amountUsd);
    if (A <= 0n) throw new KernelError("INVALID_EVENT", "amountUsd must be positive");
    const clearing = acct.clearing(p.provider);
    return {
      transfers: [
        { kind: "single", debit: acct.wallet(p.buyerRef), credit: clearing, amount: A, code: "wallet.withdraw", ref: p.buyerRef },
        { kind: "single", debit: clearing, credit: acct.buyers, amount: A, code: "wallet.withdraw", ref: p.buyerRef },
      ],
    };
  },
};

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
  WalletToppedUp: walletTopUp,
  WalletWithdrawn: walletWithdraw,
};
