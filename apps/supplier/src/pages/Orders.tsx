import { useEffect, useState } from "react";
import { Link } from "react-router";
import { explain, query } from "../api";
import { MARKETS, ORDER_STATUS } from "../labels";
import { useSession } from "../session";

type Item = { orderId: string; status: string; market: string; placedAt: string };
const TABS: [string | undefined, string][] = [
  ["paid", "待发货"],
  ["shipped", "已发货"],
  [undefined, "全部"],
];

export function Orders() {
  const { supplier } = useSession();
  const [tab, setTab] = useState<string | undefined>("paid");
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setItems(null);
    query<{ items: Item[] }>("orders.listForSupplier", { supplierId: supplier!.supplierId, status: tab }).then((r) => setItems(r.items), (e) => setError(explain(e)));
  }, [supplier, tab]);

  return (
    <>
      <div className="page-head">
        <h1>订单</h1>
      </div>
      <div className="choices" role="radiogroup" aria-label="订单状态">
        {TABS.map(([v, t]) => (
          <label key={t}>
            <input type="radio" name="tab" checked={tab === v} onChange={() => setTab(v)} />
            {t}
          </label>
        ))}
      </div>
      {error && <p className="error">{error}</p>}
      {items && items.length === 0 && <p className="empty muted">{tab === "paid" ? "没有待发货的订单。" : "暂无订单。"}</p>}
      {items && items.length > 0 && (
        <ul className="list">
          {items.map((o) => (
            <li key={o.orderId}>
              <Link className="item" to={`/orders/${o.orderId}`}>
                <span>
                  发往{MARKETS.find((m) => m.code === o.market)?.name ?? o.market}
                  <span className="muted small"> {new Date(o.placedAt).toLocaleDateString("zh-CN")}</span>
                </span>
                <span className="status">{ORDER_STATUS[o.status] ?? o.status}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
