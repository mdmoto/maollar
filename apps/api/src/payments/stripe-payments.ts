import type { Db } from "@maollar/core";
import { captureOrder, domainKernel, recordTopUp } from "@maollar/domain";
import type { StripeClient } from "../integrations/stripe.js";
import { toErrorBody } from "../protocol/registry.js";

/**
 * 把一笔已在 Stripe 付款成功的 PaymentIntent 记进账本（订单收款或钱包充值）。
 * Webhook 和后台"向 Stripe 核对付款"共用这一段；幂等键是 pi:<id>，同一笔付款无论来几次都只记一次。
 * 失败时把原因写进 webhook_failures（后台能看到），成功时把之前的失败记录标为已解决。
 */
export type ApplyResult =
  | ({ ok: true; orderId: string | null; kind: "order" | "topup"; ignored?: string } & Record<string, unknown>)
  | { ok: false; retry: boolean; code: string; message: string; orderId: string | null };

export async function applyStripePayment(db: Db, stripe: StripeClient, paymentIntentId: string, event?: { id: string; type: string }): Promise<ApplyResult> {
  let orderId: string | null = null;
  try {
    const paid = await stripe.capturedAmounts(paymentIntentId);
    orderId = paid.orderId;
    if (paid.kind === "topup" && paid.buyerRef) {
      const r = await recordTopUp(db, domainKernel, { buyerRef: paid.buyerRef, provider: "stripe", providerRef: paymentIntentId, amountUsd: paid.amountUsd, providerFeeUsd: paid.feeUsd });
      await resolveFailure(db, paymentIntentId);
      return { ...(r as object), ok: true, orderId: null, kind: "topup" };
    }
    if (!paid.orderId) return { ok: true, orderId: null, kind: "order", ignored: "no orderId" };
    const r = await captureOrder(db, domainKernel, {
      orderId: paid.orderId,
      provider: "stripe",
      providerRef: paymentIntentId,
      amountUsd: paid.amountUsd,
      providerFeeUsd: paid.feeUsd,
      idempotencyKey: `pi:${paymentIntentId}`,
    });
    await resolveFailure(db, paymentIntentId);
    return { ...(r as object), ok: true, orderId: paid.orderId, kind: "order" };
  } catch (e) {
    const { status, body } = toErrorBody(e);
    // 临时错误（服务故障、并发冲突）让 Stripe 重试；业务上不可能成功的（如订单不存在、金额不符）不重试，等人处理（docs/07 B19）
    const retry = status >= 500 || body.error.code === "CONCURRENCY_CONFLICT";
    // INTERNAL 的说明对外只有 "internal error"：这里记下真正的原因，后台才能判断
    const message = body.error.code === "INTERNAL" && e instanceof Error ? e.message.slice(0, 500) : body.error.message;
    console.error(JSON.stringify({ payment: "stripe", paymentIntentId, event: event?.id, code: body.error.code, message }));
    await recordFailure(db, { paymentRef: paymentIntentId, eventId: event?.id ?? null, eventType: event?.type ?? null, orderId, code: body.error.code, message }).catch(() => {});
    return { ok: false, retry, code: body.error.code, message, orderId };
  }
}

async function recordFailure(db: Db, f: { paymentRef: string; eventId: string | null; eventType: string | null; orderId: string | null; code: string; message: string }) {
  await db.query(
    `INSERT INTO webhook_failures (payment_ref, provider, event_id, event_type, order_id, code, message)
     VALUES ($1, 'stripe', $2, $3, $4, $5, $6)
     ON CONFLICT (payment_ref) DO UPDATE SET event_id = COALESCE(EXCLUDED.event_id, webhook_failures.event_id),
       event_type = COALESCE(EXCLUDED.event_type, webhook_failures.event_type), order_id = COALESCE(EXCLUDED.order_id, webhook_failures.order_id),
       code = EXCLUDED.code, message = EXCLUDED.message, attempts = webhook_failures.attempts + 1, last_at = now(), resolved_at = NULL`,
    [f.paymentRef, f.eventId, f.eventType, f.orderId, f.code, f.message],
  );
}

async function resolveFailure(db: Db, paymentRef: string) {
  await db.query("UPDATE webhook_failures SET resolved_at = now() WHERE payment_ref = $1 AND resolved_at IS NULL", [paymentRef]);
}
