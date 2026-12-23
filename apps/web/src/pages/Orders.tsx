import { useEffect, useState } from "react";
import { Link, Navigate } from "react-router";
import { query } from "../api";
import { useI18n } from "../i18n";
import type { MessageKey } from "../messages";
import { useSession } from "../session";

type Item = { orderId: string; status: string; totalUsd: string; placedAt: string };

export function Orders() {
  const { charged, t, date, explain } = useI18n();
  const { me, loading } = useSession();
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (me) query<{ items: Item[] }>("orders.listMine", { limit: 50 }).then((r) => setItems(r.items), (e) => setError(explain(e)));
  }, [me]); // eslint-disable-line react-hooks/exhaustive-deps

  if (loading) return <p className="muted">{t("loading")}</p>;
  if (!me) return <Navigate to="/signin?next=/orders" replace />;
  return (
    <>
      <h1 className="page-title">{t("orders.title")}</h1>
      {error && <p className="error">{error}</p>}
      {items && items.length === 0 && (
        <div className="empty">
          <p className="muted">{t("orders.empty")}</p>
          <Link className="button" to="/">
            {t("cart.browse")}
          </Link>
        </div>
      )}
      {items && items.length > 0 && (
        <ul className="list" style={{ maxWidth: "40rem" }}>
          {items.map((o) => (
            <li key={o.orderId}>
              <Link to={`/orders/${o.orderId}`}>
                <span className="oid" dir="ltr" style={{ justifySelf: "start" }}>
                  {o.orderId}
                </span>
                <span className="num" style={{ fontWeight: 600 }}>
                  {charged(o.totalUsd)}
                </span>
                <span className="xs muted">{t("orders.placed", { date: date(o.placedAt) })}</span>
                <span>
                  <span className={`status ${o.status}`}>{t(`status.${o.status}` as MessageKey)}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
