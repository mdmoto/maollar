import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { command, explain, query } from "../api";
import { MARKET, ORDER_STATUS } from "../labels";
import { Tag, useLoad, usd, when } from "../util";

type Item = { orderId: string; status: string; market: string; totalUsd: string; refundedUsd: string; suppliers: number; placedAt: string; afterSaleOpen: boolean };
const TABS: [string | undefined, string][] = [
  [undefined, "全部"],
  ["after_sale", "售后待处理"],
  ["placed", "待付款"],
  ["paid", "待发货"],
  ["shipped", "已发货"],
  ["delivered", "已收货"],
  ["refunded", "已退款"],
  ["cancelled", "已取消"],
];

/** 付款提醒的类型 */
const ALERT: Record<string, string> = {
  AUTO_REFUNDED: "付款不入账，已自动退回",
  DUPLICATE_PAYMENT: "付款不入账，自动退回失败",
  REFUND_MISMATCH: "退款与 Stripe 不符",
  REFUND_RECONCILE_FAILED: "退款对账失败",
};

export function Orders() {
  const [params, setParams] = useSearchParams();
  const status = params.get("status") || undefined;
  const navigate = useNavigate();
  const [dismissError, setDismissError] = useState<string | null>(null);
  const { data, error } = useLoad(() => query<{ items: Item[] }>("admin.orders", status ? { status } : {}), [status]);
  const failures = useLoad(() => query<{ items: { paymentRef: string; orderId: string | null; code: string; message: string; attempts: number; lastAt: string }[] }>("payments.failures", {}), []);
  return (
    <>
      <div className="page-head">
        <div>
          <h1>订单与退款</h1>
          <p className="muted">买家的售后申请在订单详情里处理：判定责任方后退款（申请自动结束），或写明理由驳回。规则见 docs/03《退款与责任》。</p>
        </div>
      </div>
      <div className="tabs">
        {TABS.map(([v, t]) => (
          <button key={t} type="button" aria-pressed={status === v} onClick={() => setParams(v ? { status: v } : {})}>
            {t}
          </button>
        ))}
      </div>
      {failures.data?.items.length ? (
        <div className="panel warn" role="alert">
          <h3>付款提醒（{failures.data.items.length}）</h3>
          <p className="xs muted">
            没能入账的付款：打开订单，用"向 Stripe 核对付款"重新入账。重复付款、订单取消后才到的付款，系统已自动整笔退回，看过点"知道了"。退款和 Stripe 对不上的，每天对账时会自动补退少退的部分；退多了的要到 Stripe 后台核对。
          </p>
          {dismissError && <p className="error">{dismissError}</p>}
          <ul className="list">
            {failures.data.items.map((f) => (
              <li key={f.paymentRef}>
                <strong>{ALERT[f.code] ?? f.code}</strong> · {f.orderId ? <a href={`/orders/${f.orderId}`}>{f.orderId}</a> : <code>{f.paymentRef}</code>} · {f.message} · 第 {f.attempts} 次 · {when(f.lastAt)}
                {f.code === "AUTO_REFUNDED" && (
                  <>
                    {" "}
                    <button
                      type="button"
                      className="small quiet"
                      onClick={() =>
                        void command("payments.dismiss", { paymentRef: f.paymentRef })
                          .then(() => failures.reload())
                          .catch((e) => setDismissError(explain(e)))
                      }
                    >
                      知道了
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {error && <p className="error">{error}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>订单</th>
              <th>下单时间</th>
              <th>发往</th>
              <th className="r">商家数</th>
              <th className="r">金额</th>
              <th className="r">已退</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            {data?.items.map((o) => (
              <tr key={o.orderId} className="link" onClick={() => navigate(`/orders/${o.orderId}`)}>
                <td>
                  <code>{o.orderId}</code>
                </td>
                <td className="num">{when(o.placedAt)}</td>
                <td>{MARKET[o.market] ?? o.market}</td>
                <td className="r num">{o.suppliers}</td>
                <td className="r num">{usd(o.totalUsd)}</td>
                <td className="r num faint">{Number(o.refundedUsd) ? usd(o.refundedUsd) : "—"}</td>
                <td>
                  <Tag map={ORDER_STATUS} value={o.status} />
                  {o.afterSaleOpen && <span className="tag warn">售后待处理</span>}
                </td>
              </tr>
            ))}
            {data && data.items.length === 0 && (
              <tr>
                <td colSpan={7} className="empty">
                  没有订单
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
