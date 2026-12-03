import { acct, readBalance, spendable, type Actor, type Db } from "@maollar/core";
import { formatAmount } from "@maollar/shared";
import { DomainError } from "./common.js";
import type { DomainKernel } from "./kernel.js";
import { buyerOf, captureOrder, getOrder } from "./orders.js";

/**
 * 预付余额（负责人 2026-12-03：功能做好但先不开放，确认合规后再开）。
 * 平台不设 AI 消费上限：余额本身就是上限，买家给自己 AI 的额度由买家自己在 AI 那边设置。
 * 余额只能用于本平台购物，不计息、不能转让；可以提现原路退回。
 */
export const WALLET_STREAM = "wallet";

export async function walletBalance(db: Db, buyerRef: string) {
  return formatAmount(spendable(await readBalance(db, acct.wallet(buyerRef))));
}

export async function recordTopUp(
  db: Db,
  kernel: DomainKernel,
  input: { buyerRef: string; provider: string; providerRef: string; amountUsd: string; providerFeeUsd: string },
) {
  const r = await kernel.commit(db, {
    streamType: WALLET_STREAM,
    streamId: input.buyerRef,
    expectedVersion: "any",
    type: "WalletToppedUp",
    public: { ...input },
    actor: { kind: "provider", id: input.provider },
    idempotency: { scope: input.provider, key: `topup:${input.providerRef}` },
  });
  return { seq: r.event.seq, duplicate: r.duplicate };
}

/** 用余额支付订单：买家本人或持 wallet.pay 授权的 AI；余额不足时整笔拒绝 */
export async function payOrderFromWallet(db: Db, kernel: DomainKernel, actor: Actor, orderId: string) {
  const buyerRef = buyerOf(actor);
  const order = await getOrder(db, orderId);
  if (order.buyerRef !== buyerRef) throw new DomainError("FORBIDDEN", "not your order");
  if (order.status !== "placed") throw new DomainError("INVALID_STATE", `order is ${order.status}`);
  return captureOrder(db, kernel, {
    orderId,
    provider: "wallet",
    amountUsd: order.placed!.totals.totalUsd,
    providerFeeUsd: "0",
    idempotencyKey: `wallet:${orderId}`,
  });
}

/** 提现：管理员在支付渠道原路退款后记账（自动化见 docs/07） */
export async function recordWithdrawal(
  db: Db,
  kernel: DomainKernel,
  actor: Actor,
  input: { buyerRef: string; provider: string; providerRef?: string | undefined; amountUsd: string },
  idempotencyKey?: string | null,
) {
  if (actor.kind !== "admin") throw new DomainError("FORBIDDEN", "admin only");
  const r = await kernel.commit(db, {
    streamType: WALLET_STREAM,
    streamId: input.buyerRef,
    expectedVersion: "any",
    type: "WalletWithdrawn",
    public: Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as never,
    actor,
    ...(idempotencyKey ? { idempotency: { scope: `admin:${actor.id}`, key: idempotencyKey } } : {}),
  });
  return { seq: r.event.seq };
}
