import { useNavigate, useSearchParams } from "react-router";
import { query } from "../api";
import { MARKET, ORDER_STATUS } from "../labels";
import { Tag, useLoad, usd, when } from "../util";

type Item = { orderId: string; status: string; market: string; totalUsd: string; refundedUsd: string; suppliers: number; placedAt: string };
const TABS: [string | undefined, string][] = [
  [undefined, "全部"],
  ["placed", "待付款"],
  ["paid", "待发货"],
  ["shipped", "已发货"],
  ["delivered", "已收货"],
  ["refunded", "已退款"],
  ["cancelled", "已取消"],
];

export function Orders() {
  const [params, setParams] = useSearchParams();
  const status = params.get("status") || undefined;
  const navigate = useNavigate();
  const { data, error } = useLoad(() => query<{ items: Item[] }>("admin.orders", status ? { status } : {}), [status]);
  return (
    <>
      <div className="page-head">
        <div>
          <h1>订单与退款</h1>
          <p className="muted">售后纠纷在订单详情里判定责任方并退款，规则见 docs/03《退款与责任》。</p>
        </div>
      </div>
      <div className="tabs">
        {TABS.map(([v, t]) => (
          <button key={t} type="button" aria-pressed={status === v} onClick={() => setParams(v ? { status: v } : {})}>
            {t}
          </button>
        ))}
      </div>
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
