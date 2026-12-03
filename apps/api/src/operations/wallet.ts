import { buyerOf, domainKernel, payOrderFromWallet, recordWithdrawal, walletBalance } from "@maollar/domain";
import { z } from "zod/v4";
import { ApiError, defineOperation, type OpContext } from "../protocol/registry.js";

/**
 * 预付余额（默认关闭：services.features.wallet = false 时所有余额操作返回 FEATURE_DISABLED）。
 * 余额只能在本平台购物，不计息、不能转让，可以提现原路退回。
 */
function enabled(ctx: OpContext) {
  if (!ctx.services.features.wallet) throw new ApiError(503, "FEATURE_DISABLED", "prepaid balance is not available yet");
}
const usd2 = z.string().regex(/^\d+(\.\d{1,2})?$/);

export const walletGet = defineOperation({
  id: "wallet.get",
  kind: "query",
  audience: ["buyer", "agent"],
  scope: "wallet.pay",
  summary: { en: "The buyer's prepaid balance (USD).", zh: "买家的预付余额（美元）。" },
  input: z.object({}),
  output: z.object({ balanceUsd: z.string() }),
  async handler(_input, ctx) {
    enabled(ctx);
    return { balanceUsd: await walletBalance(ctx.db(), buyerOf(ctx.actor!)) };
  },
});

export const walletTopUp = defineOperation({
  id: "wallet.topUp",
  kind: "command",
  audience: ["buyer"],
  summary: { en: "Get a payment page to add funds to the prepaid balance. Only the buyer can top up.", zh: "获取充值付款页，只能由买家本人充值。" },
  input: z.object({ amountUsd: usd2 }),
  output: z.object({ url: z.string(), sessionId: z.string() }),
  async handler(input, ctx) {
    enabled(ctx);
    const stripe = ctx.services.stripe;
    if (!stripe) throw new ApiError(503, "PAYMENTS_UNAVAILABLE", "payments are not configured yet");
    const amount = Number(input.amountUsd);
    if (amount < 5 || amount > 2000) throw new ApiError(400, "INVALID_INPUT", "top-up must be between 5 and 2000 USD");
    const buyerRef = buyerOf(ctx.actor!);
    const ref = `top_${ctx.idempotencyKey ?? crypto.randomUUID()}`.slice(0, 64);
    return stripe.createCheckout({ orderId: ref, kind: "topup", buyerRef, lines: [{ name: "MaoMall balance", unitPriceUsd: input.amountUsd, qty: 1 }], shipping: [] });
  },
});

export const paymentsPayWithWallet = defineOperation({
  id: "payments.payWithWallet",
  kind: "command",
  audience: ["buyer", "agent"],
  scope: "wallet.pay",
  summary: {
    en: "Pay an order from the prepaid balance. The buyer, or an agent the buyer authorized with wallet.pay, can do this without a payment page.",
    zh: "用预付余额支付订单。买家本人或持 wallet.pay 授权的 AI 可以直接支付，无需付款页。",
  },
  input: z.object({ orderId: z.string() }),
  output: z.object({ seq: z.number().int(), duplicate: z.boolean() }),
  async handler(input, ctx) {
    enabled(ctx);
    const r = await payOrderFromWallet(ctx.db(), domainKernel, ctx.actor!, input.orderId);
    return { seq: r.seq, duplicate: r.duplicate };
  },
});

export const walletRecordWithdrawal = defineOperation({
  id: "wallet.recordWithdrawal",
  kind: "command",
  audience: ["admin"],
  summary: { en: "Record a balance refunded to the buyer through the payment provider.", zh: "登记已通过支付渠道原路退还的余额。" },
  input: z.object({ buyerRef: z.string(), provider: z.string(), providerRef: z.string().optional(), amountUsd: usd2 }),
  output: z.object({ seq: z.number().int() }),
  async handler(input, ctx) {
    enabled(ctx);
    return recordWithdrawal(ctx.db(), domainKernel, ctx.actor!, input, ctx.idempotencyKey);
  },
});

export const WALLET_OPERATIONS = [walletGet, walletTopUp, paymentsPayWithWallet, walletRecordWithdrawal] as const;
