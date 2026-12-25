import type { Db } from "@maollar/core";
import { captureOrder, domainKernel, recordTopUp } from "@maollar/domain";
import { toCents, type StripeClient } from "../integrations/stripe.js";
import { toErrorBody } from "../protocol/registry.js";

/**
 * 把一笔已在 Stripe 付款成功的 PaymentIntent 记进账本（订单收款或钱包充值）。
 * Webhook 和后台"向 Stripe 核对付款"共用这一段；幂等键是 pi:<id>，同一笔付款无论来几次都只记一次。
 * 失败时把原因写进 webhook_failures（后台能看到），成功时把之前的失败记录标为已解决。
 */
export type ApplyResult =
  | ({ ok: true; orderId: string | null; kind: "order" | "topup"; ignored?: string } & Record<string, unknown>)
  | { ok: false; retry: boolean; code: string; message: string; orderId: string | null };

/** 给管理员发提醒（发不出去不影响处理） */
export type Notify = (subject: string, text: string) => Promise<void>;

export async function applyStripePayment(
  db: Db,
  stripe: StripeClient,
  paymentIntentId: string,
  event?: { id: string; type: string },
  notify?: Notify,
): Promise<ApplyResult> {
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
    // 订单已经用另一笔付款付过（重复付款），或已经取消：这笔钱不入账，整笔退回买家，并提醒管理员（docs/07 B19）
    if (body.error.code === "INVALID_STATE" && orderId) {
      const why = /cancelled/.test(body.error.message) ? "order was cancelled before this payment arrived" : "order already paid with another payment";
      const whyZh = /cancelled/.test(body.error.message) ? "订单在付款到账前已取消" : "订单已用另一笔付款付过";
      try {
        // Stripe 会在三天内重发同一通知，而它的幂等键 24 小时后失效：先确认这笔还没退过，避免退两次
        const { rows: done } = await db.query("SELECT 1 FROM webhook_failures WHERE payment_ref = $1 AND code = 'AUTO_REFUNDED'", [paymentIntentId]);
        if (done.length || (await stripe.refundedCents(paymentIntentId)) > 0) {
          return { ok: true, orderId, kind: "order", ignored: `${why}; already refunded` };
        }
        const back = await stripe.refundAll(paymentIntentId, `unapplied-${paymentIntentId}`);
        const message = `${why}; refunded in full (${back.refundId}, ${back.status})`;
        await recordFailure(db, { paymentRef: paymentIntentId, eventId: event?.id ?? null, eventType: event?.type ?? null, orderId, code: "AUTO_REFUNDED", message });
        await notify?.(`猫楽商城：订单 ${orderId} 的一笔付款已自动退回`, `付款 ${paymentIntentId} 没有入账（${whyZh}），已整笔退回买家：${back.refundId}（${back.status}）。\n后台「订单与退款」页顶部可以看到这条记录。`).catch(() => {});
        return { ok: true, orderId, kind: "order", ignored: `${why}; refunded`, refundId: back.refundId };
      } catch (refundErr) {
        // 自动退回失败：留给管理员处理，不让 Stripe 无限重试
        const m = `${why}; automatic refund failed: ${(refundErr as Error).message}`.slice(0, 500);
        await recordFailure(db, { paymentRef: paymentIntentId, eventId: event?.id ?? null, eventType: event?.type ?? null, orderId, code: "DUPLICATE_PAYMENT", message: m }).catch(() => {});
        await notify?.(`猫楽商城：订单 ${orderId} 的一笔付款自动退回失败`, `付款 ${paymentIntentId}：${m}\n请在 Stripe 后台手动退款。`).catch(() => {});
        return { ok: false, retry: false, code: "DUPLICATE_PAYMENT", message: m, orderId };
      }
    }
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

/**
 * 退款对账（docs/07 B18）：账本里记了退给买家的钱，Stripe 上是否真的退了。
 * 按订单比对"账本退款合计"和"Stripe 已退合计"：少退的补退差额（幂等键带目标金额，重跑不会多退）；
 * Stripe 上退得比账本多（例如在 Stripe 后台手动退过）只提醒，不自动处理。问题写进 webhook_failures，后台能看到。
 */
export async function reconcileRefunds(db: Db, stripe: StripeClient, opts: { dryRun?: boolean; notify?: Notify } = {}) {
  const { rows } = await db.query<{ order_id: string; pi: string | null; refunded: string }>(
    `SELECT o.id AS order_id, o.payment->>'providerRef' AS pi, sum(t.amount)::text AS refunded
       FROM orders_view o JOIN ledger_transfers t ON t.ref = o.id AND t.code = 'refund'
      WHERE o.payment->>'provider' = 'stripe'
      GROUP BY o.id, o.payment->>'providerRef'`,
  );
  const out: { orderId: string; ledgerCents: number; stripeCents: number; action: "ok" | "refunded" | "would_refund" | "over" | "failed"; detail?: string }[] = [];
  for (const r of rows) {
    if (!r.pi) continue;
    const ledgerCents = toCents(r.refunded);
    const ref = `refund:${r.order_id}`;
    try {
      const stripeCents = await stripe.refundedCents(r.pi);
      if (stripeCents === ledgerCents) {
        out.push({ orderId: r.order_id, ledgerCents, stripeCents, action: "ok" });
        if (!opts.dryRun) await resolveFailure(db, ref);
      } else if (stripeCents > ledgerCents) {
        const detail = `Stripe refunded ${(stripeCents / 100).toFixed(2)} USD but the ledger shows ${(ledgerCents / 100).toFixed(2)}`;
        out.push({ orderId: r.order_id, ledgerCents, stripeCents, action: "over", detail });
        if (!opts.dryRun) await recordFailure(db, { paymentRef: ref, eventId: null, eventType: "refund.reconcile", orderId: r.order_id, code: "REFUND_MISMATCH", message: detail });
      } else if (opts.dryRun) {
        out.push({ orderId: r.order_id, ledgerCents, stripeCents, action: "would_refund" });
      } else {
        const diff = ledgerCents - stripeCents;
        const back = await stripe.refund(r.pi, (diff / 100).toFixed(2), `refund-reconcile-${r.order_id}-${ledgerCents}`);
        out.push({ orderId: r.order_id, ledgerCents, stripeCents, action: "refunded", detail: back.refundId });
        await resolveFailure(db, ref);
        await opts.notify?.(`猫楽商城：订单 ${r.order_id} 补退了 ${(diff / 100).toFixed(2)} 美元`, `账本已记退款、但 Stripe 上少退了 ${(diff / 100).toFixed(2)} 美元，对账任务已补退：${back.refundId}（${back.status}）。`).catch(() => {});
      }
    } catch (e) {
      const detail = (e as Error).message.slice(0, 500);
      out.push({ orderId: r.order_id, ledgerCents, stripeCents: -1, action: "failed", detail });
      if (!opts.dryRun) await recordFailure(db, { paymentRef: ref, eventId: null, eventType: "refund.reconcile", orderId: r.order_id, code: "REFUND_RECONCILE_FAILED", message: detail }).catch(() => {});
    }
  }
  return { checked: out.length, items: out.filter((x) => x.action !== "ok") };
}

/** 管理员看过的提醒（自动退回、补退的通知）标为已处理 */
export async function dismissFailure(db: Db, paymentRef: string) {
  await resolveFailure(db, paymentRef);
}
