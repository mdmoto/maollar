import { formatAmount, parseAmount } from "@maollar/shared";
import { ApiError } from "../protocol/registry.js";

/**
 * Stripe：买家付款（Checkout Session）、收款通知验签、读取实收金额与手续费、退款。
 * 统一用美元收款（是否用泰铢、里亚尔标价见 docs/07 A14）。
 * 格式依据 Stripe 公开 API：表单编码请求、Stripe-Signature（t=…,v1=HMAC-SHA256(t.payload)）。
 * 尚未用真实账号联调（docs/07 A7）。
 */
export type StripeConfig = {
  secretKey: string;
  webhookSecret: string;
  /** 付款完成/取消后跳回的前端地址，{orderId} 会被替换 */
  successUrl: string;
  cancelUrl: string;
  fetch?: typeof fetch;
  /** 测试里替换等待，免得真的等 */
  sleep?: (ms: number) => Promise<void>;
};

const API = "https://api.stripe.com/v1";

/** 美元金额（最多 8 位小数的字符串）→ 美分整数；不是整分时报错，避免静默取整 */
export function toCents(usd: string): number {
  const v = parseAmount(usd);
  if (v % 1_000_000n !== 0n) throw new Error(`${usd} is not a whole number of cents`);
  return Number(v / 1_000_000n);
}
export const fromCents = (cents: number) => formatAmount(BigInt(cents) * 1_000_000n);

function form(params: Record<string, string | number>) {
  return new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
}

export function stripeClient(cfg: StripeConfig) {
  const http = cfg.fetch ?? fetch;
  async function call<T>(method: "GET" | "POST", path: string, params?: Record<string, string | number>, idempotencyKey?: string): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${cfg.secretKey}` };
    if (method === "POST") headers["content-type"] = "application/x-www-form-urlencoded";
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
    const res = await http(`${API}${path}`, { method, headers, ...(method === "POST" && params ? { body: form(params) } : {}) });
    const body = (await res.json()) as T & { error?: { message?: string; code?: string } };
    if (!res.ok) {
      // 把 Stripe 的错误码和说明带回去（去掉其中的密钥片段），不然只看到 INTERNAL，没法判断是密钥、账号设置还是参数的问题
      const message = (body.error?.message ?? `HTTP ${res.status}`).replace(/\b(sk|rk|pk)_(test|live)_[A-Za-z0-9*]+/g, "$1_$2_…");
      const code = body.error?.code ?? `http_${res.status}`;
      throw Object.assign(new ApiError(502, "PAYMENT_PROVIDER_ERROR", `Stripe ${path} (${code}): ${message}`), { stripeCode: body.error?.code });
    }
    return body;
  }

  return {
    /** 为订单创建付款页；同一订单重复调用返回同一会话（幂等键） */
    async createCheckout(order: {
      orderId: string;
      lines: { name: string; unitPriceUsd: string; qty: number }[];
      shipping: { name: string; priceUsd: string }[];
      email?: string | undefined;
      /** 充值时：kind = topup，buyerRef 为充值的买家 */
      kind?: "order" | "topup";
      buyerRef?: string;
    }) {
      const meta: Record<string, string> = { orderId: order.orderId, kind: order.kind ?? "order", ...(order.buyerRef ? { buyerRef: order.buyerRef } : {}) };
      const p: Record<string, string | number> = {
        mode: "payment",
        client_reference_id: order.orderId,
        success_url: cfg.successUrl.replace("{orderId}", order.orderId),
        cancel_url: cfg.cancelUrl.replace("{orderId}", order.orderId),
      };
      for (const [k, v] of Object.entries(meta)) {
        p[`metadata[${k}]`] = v;
        p[`payment_intent_data[metadata][${k}]`] = v;
      }
      const items = [
        ...order.lines.map((l) => ({ name: l.name, cents: toCents(l.unitPriceUsd), qty: l.qty })),
        ...order.shipping.map((s) => ({ name: s.name, cents: toCents(s.priceUsd), qty: 1 })),
      ];
      items.forEach((it, i) => {
        p[`line_items[${i}][price_data][currency]`] = "usd";
        p[`line_items[${i}][price_data][unit_amount]`] = it.cents;
        p[`line_items[${i}][price_data][product_data][name]`] = it.name;
        p[`line_items[${i}][quantity]`] = it.qty;
      });
      if (order.email) p.customer_email = order.email;
      const s = await call<{ id: string; url: string }>("POST", "/checkout/sessions", p, `checkout-${meta.kind}-${order.orderId}`);
      return { sessionId: s.id, url: s.url };
    },

    /** 实收：从 PaymentIntent 的最新扣款读取结算交易（美元金额、手续费） */
    async capturedAmounts(paymentIntentId: string) {
      type Pi = {
        id: string;
        currency?: string;
        amount_received?: number;
        metadata?: { orderId?: string; kind?: string; buyerRef?: string };
        latest_charge?: { id: string; balance_transaction?: { amount: number; fee: number; currency: string; exchange_rate: number | null } | null };
      };
      const sleep = cfg.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      // "付款完成"通知到的那一刻，结算明细（实收、手续费）可能还没生成：需要换汇结算（香港账号结算港币）时常晚几秒。
      // 2026-12-24 三笔付款的第一次通知都因此失败、靠 Stripe 重发才入账；这里先等一等再读，最多约 5 秒（Stripe 等回复有时限，不能等太久；还读不到就返回 500 让 Stripe 稍后重发）
      let pi: Pi | null = null;
      for (const wait of [0, 1000, 2000, 2500]) {
        if (wait) await sleep(wait);
        pi = await call<Pi>("GET", `/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=latest_charge.balance_transaction`);
        if (pi.latest_charge?.balance_transaction) break;
      }
      const paid = pi!;
      const bt = paid.latest_charge?.balance_transaction;
      if (!bt) throw new Error("payment has no balance transaction yet");
      let amountCents = bt.amount;
      let feeCents = bt.fee;
      // 结算币种不是美元（香港账号默认结算港币）：实收按买家付的美元金额；手续费按这笔交易本身的换算比例折回美元
      if (bt.currency !== "usd") {
        if (paid.currency !== "usd" || !paid.amount_received || !bt.amount) throw new Error(`cannot convert settlement currency ${bt.currency} back to USD`);
        amountCents = paid.amount_received;
        feeCents = Math.round((bt.fee * paid.amount_received) / bt.amount);
      }
      return {
        orderId: paid.metadata?.orderId ?? null,
        kind: (paid.metadata?.kind ?? "order") as "order" | "topup",
        buyerRef: paid.metadata?.buyerRef ?? null,
        chargeId: paid.latest_charge!.id,
        amountUsd: fromCents(amountCents),
        feeUsd: fromCents(feeCents),
        exchangeRate: bt.exchange_rate,
        settlementCurrency: bt.currency,
      };
    },

    /** 找这笔订单在 Stripe 上已成功的付款（后台核对用）：先查付款页（按订单号），再用付款搜索兜底 */
    async findOrderPayment(orderId: string): Promise<string | null> {
      const sessions = await call<{ data: { client_reference_id: string | null; payment_status: string; payment_intent: string | null }[] }>("GET", "/checkout/sessions?limit=100");
      const hit = sessions.data.find((x) => x.client_reference_id === orderId && x.payment_status === "paid" && x.payment_intent);
      if (hit) return hit.payment_intent;
      const q = encodeURIComponent(`metadata['orderId']:'${orderId.replace(/'/g, "")}' AND status:'succeeded'`);
      const found = await call<{ data: { id: string }[] }>("GET", `/payment_intents/search?query=${q}&limit=1`);
      return found.data[0]?.id ?? null;
    },

    /** 整笔退回（重复付款等不入账的付款，docs/07 B19） */
    async refundAll(paymentIntentId: string, idempotencyKey: string) {
      const r = await call<{ id: string; status: string; amount: number }>("POST", "/refunds", { payment_intent: paymentIntentId, "metadata[reason]": "maollar_unapplied_payment" }, idempotencyKey);
      return { refundId: r.id, status: r.status, amountCents: r.amount };
    },
    /** 这笔付款在 Stripe 已退（含处理中）的总额，单位：美分（对账用，docs/07 B18） */
    async refundedCents(paymentIntentId: string) {
      const r = await call<{ data: { amount: number; status: string }[]; has_more: boolean }>("GET", `/refunds?payment_intent=${encodeURIComponent(paymentIntentId)}&limit=100`);
      return r.data.filter((x) => x.status === "succeeded" || x.status === "pending" || x.status === "requires_action").reduce((n, x) => n + x.amount, 0);
    },
    async refund(paymentIntentId: string, amountUsd: string, idempotencyKey: string) {
      const r = await call<{ id: string; status: string }>("POST", "/refunds", { payment_intent: paymentIntentId, amount: toCents(amountUsd) }, idempotencyKey);
      return { refundId: r.id, status: r.status };
    },

    /** 验证收款通知签名（容忍 5 分钟时差），返回事件 */
    async verifyWebhook(payload: string, header: string | null, now = Date.now()) {
      if (!header) throw new Error("missing Stripe-Signature");
      const parts = Object.fromEntries(
        header.split(",").map((kv) => {
          const i = kv.indexOf("=");
          return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
        }),
      );
      const t = Number(parts.t);
      const signatures = header.split(",").filter((kv) => kv.trim().startsWith("v1=")).map((kv) => kv.trim().slice(3));
      if (!t || !signatures.length) throw new Error("malformed Stripe-Signature");
      if (Math.abs(now / 1000 - t) > 300) throw new Error("webhook timestamp outside tolerance");
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(cfg.webhookSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`)));
      const expected = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
      const ok = signatures.some((s) => s.length === expected.length && [...s].reduce((d, c, i) => d | (c.charCodeAt(0) ^ expected.charCodeAt(i)), 0) === 0);
      if (!ok) throw new Error("webhook signature does not match");
      return JSON.parse(payload) as { id: string; type: string; data: { object: Record<string, unknown> } };
    },
  };
}

export type StripeClient = ReturnType<typeof stripeClient>;
