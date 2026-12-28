import { useEffect, useState, type FormEvent } from "react";
import { Link, useParams } from "react-router";
import { ApiError, command, explain, privateFileUrl, query } from "../api";
import { ConfirmBar } from "../components/ConfirmBar";
import { useCounts } from "../components/Layout";
import { LIABILITY, MARKET, ORDER_STATUS } from "../labels";
import { money, Tag, useLoad, usd, when } from "../util";

/** 订单里只有编号：商品标题和商家名称另外取 */
function useNames(o: Order | null) {
  return useLoad(async () => {
    if (!o) return { products: {} as Record<string, string>, suppliers: {} as Record<string, string> };
    const ids = [...new Set(o.lines.map((l) => l.productId))];
    const ps = await Promise.all(ids.map((id) => query<{ product: { title: Record<string, string> } }>("product.get", { productId: id }).then((r) => [id, r.product.title.zh ?? r.product.title.en ?? id] as const).catch(() => [id, id] as const)));
    const ss = await query<{ items: { supplierId: string; companyName: string | null }[] }>("admin.suppliers");
    return { products: Object.fromEntries(ps), suppliers: Object.fromEntries(ss.items.map((s) => [s.supplierId, s.companyName ?? s.supplierId])) };
  }, [o?.orderId]);
}

type Order = {
  orderId: string;
  status: string;
  market: string;
  lines: { lineId: string; productId: string; skuId: string; supplierId: string; qty: number; unitPriceUsd: string; lineTotalUsd: string; unitCost: string; costCurrency: string }[];
  shipping: { supplierId: string; route?: string; payee?: string; priceUsd: string; cost: string; currency: string; weightKg: string }[];
  shipments: { supplierId: string; carrier: string; trackingNumber: string | null }[];
  totals: { itemsUsd: string; shippingUsd: string; totalUsd: string } | null;
  payment: { provider: string; providerRef?: string; amountUsd: string; providerFeeUsd?: string } | null;
  refunds: { amountUsd: string; toBuyerUsd?: string; liability?: string; seq?: number }[];
  shipTo: { name: string; line1: string; line2?: string; city: string; region?: string; postalCode?: string; country: string; phone?: string; email?: string } | null;
  placedAt: string;
  autoConfirmAt?: string | null;
  afterSaleUntil?: string | null;
  afterSale?: AfterSale | null;
};

type AfterSale = {
  requestId: string;
  status: "open" | "closed";
  reason: string;
  amountUsd: string;
  description: string | null;
  photos: string[];
  at: string;
  answers: { supplierId: string; stance: string; note: string | null; at: string }[];
  outcome: string | null;
  note: string | null;
  closedAt: string | null;
};

export const REFUND_REASON: Record<string, string> = {
  not_received: "没收到货",
  damaged: "商品破损",
  wrong_item: "发错货",
  not_as_described: "与描述不符",
  missing_parts: "缺件",
  changed_mind: "不想要了",
  other: "其他",
};
const OUTCOME: Record<string, string> = { refunded: "已退款", rejected: "平台已驳回", withdrawn: "买家已撤回" };

/** 私有照片（需要登录才能取）：取回后用本地地址显示 */
function PrivatePhoto({ sha }: { sha: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let u: string | null = null;
    void privateFileUrl(sha).then((x) => setUrl((u = x)));
    return () => {
      if (u) URL.revokeObjectURL(u);
    };
  }, [sha]);
  return url ? (
    <a href={url} target="_blank" rel="noreferrer">
      <img src={url} alt="买家照片" className="as-photo" />
    </a>
  ) : (
    <span className="as-photo empty" />
  );
}

/** 买家的售后申请：原因、金额、说明、照片、商家意见；未结束时可以驳回（退款用下面的退款表单，退款后申请自动结束） */
function AfterSalePanel({ a, orderId, supplierName, onDone }: { a: AfterSale; orderId: string; supplierName(id: string): string; onDone(): Promise<void> }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function reject(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await command("orders.rejectRefundRequest", { orderId, requestId: a.requestId, note: note.trim() });
      await onDone();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className={`panel${a.status === "open" ? " warn" : ""}`}>
      <h3>售后申请 {a.status === "open" ? <span className="tag warn">待处理</span> : <span className="tag">{OUTCOME[a.outcome ?? ""] ?? a.outcome}</span>}</h3>
      <dl className="kv" style={{ marginTop: "0.5rem" }}>
        <dt>原因</dt>
        <dd>{REFUND_REASON[a.reason] ?? a.reason}</dd>
        <dt>申请金额</dt>
        <dd className="num">{usd(a.amountUsd)}</dd>
        <dt>时间</dt>
        <dd>{when(a.at)}</dd>
      </dl>
      {a.description && <p style={{ whiteSpace: "pre-wrap", marginTop: "0.5rem" }}>{a.description}</p>}
      {a.photos.length > 0 && (
        <div className="as-photos">
          {a.photos.map((p) => (
            <PrivatePhoto key={p} sha={p} />
          ))}
        </div>
      )}
      {a.answers.map((x) => (
        <p key={x.at} className="small" style={{ marginTop: "0.5rem" }}>
          <strong>{supplierName(x.supplierId)}</strong>：{x.stance === "accept" ? "同意退款" : "有异议"}
          {x.note && <>。{x.note}</>}
        </p>
      ))}
      {a.status === "open" && a.answers.length === 0 && <p className="xs muted">商家还没表态。</p>}
      {a.status === "closed" && a.note && (
        <p className="small" style={{ marginTop: "0.5rem" }}>
          处理说明：{a.note}
        </p>
      )}
      {a.status === "open" && (
        <form onSubmit={reject} style={{ marginTop: "0.75rem" }}>
          <p className="xs muted">同意退款：在下面的退款表单里判定责任方并退款（金额已按申请填好），申请会自动结束。不同意：写明理由驳回，买家能看到。</p>
          <label htmlFor="as-note">驳回理由（买家能看到）</label>
          <textarea id="as-note" rows={3} value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} />
          <button className="quiet" disabled={busy || note.trim().length < 5}>
            {busy ? "正在驳回…" : "驳回申请"}
          </button>
          {error && <p className="error">{error}</p>}
        </form>
      )}
    </div>
  );
}

function Refund({ o, onDone, supplierName }: { o: Order; onDone(): Promise<void>; supplierName(id: string): string }) {
  const refunded = o.refunds.reduce((t, r) => t + Number(r.amountUsd), 0);
  const left = Math.max(0, Number(o.payment?.amountUsd ?? 0) - refunded);
  const suppliers = [...new Set(o.lines.map((l) => l.supplierId))];
  // 有未处理的售后申请时，金额默认按申请填
  const asked = o.afterSale?.status === "open" ? Math.min(left, Number(o.afterSale.amountUsd)) : left;
  const [amount, setAmount] = useState(asked.toFixed(2));
  const [liability, setLiability] = useState<"buyer" | "supplier" | "platform">("supplier");
  const [promise, setPromise] = useState(false);
  const [supplierId, setSupplierId] = useState(suppliers[0] ?? "");
  const [reason, setReason] = useState("");
  // 同一次退款重试时用同一个幂等键：账已记而 Stripe 没退成功时，重试不会重复记账
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const LIAB_TEXT: Record<string, string> = { buyer: "买家", supplier: "商家", platform: "平台" };
  // 第一步点"退款"只出现确认条；在确认条里再点才真正退款（10 分钟内同样的退款会再确认一次）
  const [confirming, setConfirming] = useState<{ repeat: boolean; text: string } | null>(null);
  function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setResult(null);
    setConfirming({ repeat: false, text: `确认退给买家 $${Number(amount).toFixed(2)}？\n责任方：${LIAB_TEXT[liability]}。退款提交后不能撤回。` });
  }
  async function doRefund(confirmRepeat: boolean) {
    const n = Number(amount).toFixed(2);
    setBusy(true);
    setError(null);
    try {
      const r = await command<{ toBuyerUsd: string; providerRefund: { status: string } | null }>(
        "orders.refund",
        {
          orderId: o.orderId,
          amountUsd: n,
          liability,
          ...(liability === "buyer" && promise ? { unconditionalPromise: true } : {}),
          ...((liability === "supplier" || (liability === "buyer" && promise)) && supplierId ? { supplierId } : {}),
          ...(reason.trim() ? { reason: reason.trim() } : {}),
          ...(confirmRepeat ? { confirmRepeat: true } : {}),
        },
        key,
      );
      setConfirming(null);
      setResult(`已退款：退给买家 ${usd(r.toBuyerUsd)}${r.providerRefund ? `，Stripe 退款状态 ${r.providerRefund.status}` : "（支付渠道未退款：未配置或金额为 0）"}。要再退一笔请重新填写金额。`);
      // 清空金额：再点按钮不会重复退款，要再退必须重新填写
      setAmount("");
      setReason("");
      setKey(crypto.randomUUID());
      await onDone();
    } catch (err) {
      if (err instanceof ApiError && err.code === "DUPLICATE_REFUND" && !confirmRepeat) {
        setConfirming({ repeat: true, text: `10 分钟内已经退过一笔同样的款（$${n}，${LIAB_TEXT[liability]}责任）。\n确定要再退一次吗？` });
      } else {
        setConfirming(null);
        setError(explain(err));
        await onDone();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel decide" onSubmit={submit}>
      <h3>退款</h3>
      <p className="xs muted">实收 {usd(o.payment?.amountUsd ?? 0)}，已退 {usd(refunded)}，最多还能退 {usd(left)}。</p>
      <div>
        <label htmlFor="amt">退款金额（美元）</label>
        <input id="amt" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required />
      </div>
      <div className="radio-cards" role="radiogroup" aria-label="责任方">
        {LIABILITY.map((l) => (
          <label key={l.value}>
            <input type="radio" name="liability" checked={liability === l.value} onChange={() => setLiability(l.value)} />
            {l.text}
            <small>{l.detail}</small>
          </label>
        ))}
      </div>
      {liability === "buyer" && (
        <label className="check">
          <input type="checkbox" checked={promise} onChange={(e) => setPromise(e.target.checked)} />
          商家承诺过无条件退款（按商家责任处理）
        </label>
      )}
      {(liability === "supplier" || (liability === "buyer" && promise)) && suppliers.length > 1 && (
        <div>
          <label htmlFor="sup">由哪家商家承担</label>
          <select id="sup" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
            {suppliers.map((s) => (
              <option key={s} value={s}>
                {supplierName(s)}
              </option>
            ))}
          </select>
        </div>
      )}
      <div>
        <label htmlFor="why">原因（记入公开账本前会去掉个人信息，可选）</label>
        <input id="why" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
      </div>
      {confirming ? (
        <ConfirmBar
          message={confirming.text}
          confirmLabel={confirming.repeat ? "确定再退一次" : `确认退款 ${usd(Number(amount) || 0)}`}
          busy={busy}
          onConfirm={() => void doRefund(confirming.repeat)}
          onCancel={() => setConfirming(null)}
        />
      ) : (
        <button disabled={busy || !(Number(amount) > 0) || Number(amount) > left + 0.0001}>{`退款 ${usd(Number(amount) || 0)}`}</button>
      )}
      {result && <p className="notice ok">{result}</p>}
      {error && <p className="error">{error}</p>}
      <p className="xs faint">支付渠道不退的手续费由经营预算承担。Maocoin 奖励照发，不扣回。</p>
    </form>
  );
}

export function OrderDetail() {
  const { orderId = "" } = useParams();
  const { refreshCounts } = useCounts();
  const { data: o, error, reload } = useLoad(() => query<Order>("orders.get", { orderId }), [orderId]);
  const names = useNames(o).data;
  const product = (id: string) => names?.products[id] ?? id;
  const supplier = (id: string) => names?.suppliers[id] ?? id;
  if (error) return <p className="error">{error}</p>;
  if (!o) return <p className="muted">正在读取…</p>;
  const canRefund = ["paid", "shipped", "delivered"].includes(o.status) && o.payment;
  const a = o.shipTo;
  return (
    <>
      <Link to="/orders" className="crumb">
        ← 订单与退款
      </Link>
      <div className="page-head">
        <div>
          <h1>
            订单 <code style={{ fontSize: "1.1rem" }}>{o.orderId}</code>
          </h1>
          <p className="muted">
            {when(o.placedAt)} · 发往{MARKET[o.market] ?? o.market} · <Tag map={ORDER_STATUS} value={o.status} />
            {o.autoConfirmAt && <> · 买家未确认的话 {when(o.autoConfirmAt)} 自动确认收货</>}
          </p>
        </div>
      </div>
      <div className="detail">
        <div className="stack">
          <section>
            <h2 style={{ marginBottom: "0.6rem" }}>明细</h2>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>商家 / 规格</th>
                    <th className="r">数量</th>
                    <th className="r">单价</th>
                    <th className="r">出厂价</th>
                    <th className="r">小计</th>
                  </tr>
                </thead>
                <tbody>
                  {o.lines.map((l) => (
                    <tr key={l.lineId}>
                      <td>
                        <Link to={`/products/${l.productId}`}>{product(l.productId)}</Link>
                        <div className="xs faint">
                          <Link to={`/suppliers/${l.supplierId}`}>{supplier(l.supplierId)}</Link> · <code>{l.skuId}</code>
                        </div>
                      </td>
                      <td className="r num">{l.qty}</td>
                      <td className="r num">{usd(l.unitPriceUsd)}</td>
                      <td className="r num faint">{money(l.unitCost, l.costCurrency)}</td>
                      <td className="r num">{usd(l.lineTotalUsd)}</td>
                    </tr>
                  ))}
                  {o.shipping.map((s) => (
                    <tr key={`ship-${s.supplierId}`}>
                      <td>
                        运费 · {s.route ?? "商家自发"} · {Number(s.weightKg).toFixed(2)} 千克
                        <div className="xs faint">
                          {supplier(s.supplierId)} · {s.payee?.startsWith("carrier:") ? "平台付给物流商" : "付给商家"}
                        </div>
                      </td>
                      <td />
                      <td />
                      <td className="r num faint">{money(s.cost, s.currency)}</td>
                      <td className="r num">{usd(s.priceUsd)}</td>
                    </tr>
                  ))}
                  {o.totals && (
                    <tr>
                      <td colSpan={4} className="r">
                        <b>合计</b>
                      </td>
                      <td className="r num">
                        <b>{usd(o.totals.totalUsd)}</b>
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
          <section className="panel">
            <h2>付款、发货、退款</h2>
            <dl className="kv">
              <dt>付款</dt>
              <dd>{o.payment ? `${usd(o.payment.amountUsd)} · ${o.payment.provider}${o.payment.providerFeeUsd ? ` · 渠道手续费 ${usd(o.payment.providerFeeUsd)}` : ""}${o.payment.providerRef ? ` · ${o.payment.providerRef}` : ""}` : "未付款"}</dd>
              <dt>发货</dt>
              <dd>{o.shipments.length ? o.shipments.map((s) => `${supplier(s.supplierId)}：${s.carrier} ${s.trackingNumber ?? ""}`).join("；") : "未发货"}</dd>
              <dt>退款</dt>
              <dd>{o.refunds.length ? o.refunds.map((r) => `${usd(r.amountUsd)}${r.liability ? ` · ${LIABILITY.find((l) => l.value === r.liability)?.text ?? r.liability}` : ""}${r.toBuyerUsd ? ` · 退给买家 ${usd(r.toBuyerUsd)}` : ""}`).join("；") : "无"}</dd>
            </dl>
          </section>
          {a && (
            <section className="panel">
              <h2>收货信息</h2>
              <p className="xs faint" style={{ marginBottom: "0.5rem" }}>
                私密信息，只给发货商家和管理员看，不进公开账本。
              </p>
              <address style={{ fontStyle: "normal", lineHeight: 1.7 }}>
                {a.name}
                <br />
                {a.line1}
                {a.line2 ? `, ${a.line2}` : ""}
                <br />
                {[a.city, a.region, a.postalCode].filter(Boolean).join(", ")} · {MARKET[a.country] ?? a.country}
                <br />
                <span className="muted">
                  {a.phone} {a.email}
                </span>
              </address>
            </section>
          )}
        </div>
        <aside>
          {o.afterSale && <AfterSalePanel a={o.afterSale} orderId={o.orderId} supplierName={supplier} onDone={async () => (await reload(), await refreshCounts())} />}
          {canRefund ? (
            <Refund o={o} supplierName={supplier} onDone={async () => (await reload(), await refreshCounts())} />
          ) : (
            <div className="panel">
              <h3>退款</h3>
              <p className="muted" style={{ marginTop: "0.5rem" }}>
                {o.status === "placed" ? "买家还没付款。" : o.status === "refunded" ? "已全额退款。" : o.status === "cancelled" ? "订单已取消。" : "当前状态不能退款。"}
              </p>
            </div>
          )}
          {(o.status === "placed" || o.status === "cancelled") && (
            <Reconcile orderId={o.orderId} cancelled={o.status === "cancelled"} onDone={async () => (await reload(), await refreshCounts())} />
          )}
        </aside>
      </div>
    </>
  );
}

/** 买家说付了、订单却还是"待付款"：向 Stripe 查这笔订单的付款，付成功了就记进账本；记不进去时显示原因 */
function Reconcile({ orderId, cancelled, onDone }: { orderId: string; cancelled: boolean; onDone: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  async function check() {
    setBusy(true);
    setResult(null);
    try {
      const r = await command<{ found: boolean; recorded: boolean; paymentRef: string | null; code?: string; message?: string }>("payments.reconcile", { orderId });
      if (r.recorded) {
        setResult(`找到付款 ${r.paymentRef}，已入账。`);
        await onDone();
      } else if (!r.found) setResult(cancelled ? "Stripe 上没有这笔订单的付款，不用处理。" : "Stripe 上没有这笔订单已成功的付款，买家可能还没付完。");
      else if (r.code === "AUTO_REFUNDED") {
        setResult(`找到付款 ${r.paymentRef}。订单已取消，这笔付款不入账，已整笔退回买家。`);
        await onDone();
      }
      else setResult(`找到付款 ${r.paymentRef}，但没能入账：${r.code} · ${r.message}`);
    } catch (e) {
      setResult(explain(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="panel">
      <h3>核对付款</h3>
      <p className="xs muted" style={{ marginTop: "0.5rem" }}>
        {cancelled
          ? "订单已取消。如果买家说取消后还是付了款，向 Stripe 查一下：找到付款会整笔退回，不入账。"
          : "买家说已经付款、这里还是待付款时，向 Stripe 查一下。付成功了会直接入账，不会重复记账。"}
      </p>
      <button type="button" className="quiet" onClick={() => void check()} disabled={busy} style={{ marginTop: "0.75rem" }}>
        {busy ? "正在核对…" : "向 Stripe 核对付款"}
      </button>
      {result && <p className="small" style={{ marginTop: "0.5rem" }}>{result}</p>}
    </div>
  );
}
