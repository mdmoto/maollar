import { useCallback, useEffect, useState } from "react";
import { Link, Navigate, useLocation, useParams, useSearchParams } from "react-router";
import { ApiError, command, query, type Order, type Product } from "../api";
import { AfterSale } from "../components/AfterSale";
import { optionLabel, sized } from "../format";
import { useI18n } from "../i18n";
import type { MessageKey } from "../messages";
import { useSession } from "../session";

export function OrderPage() {
  const { orderId = "" } = useParams();
  const [params] = useSearchParams();
  const location = useLocation();
  const { t, charged, date, num, lang, explain } = useI18n();
  const { me, loading } = useSession();
  const [o, setO] = useState<Order | null>(null);
  const [products, setProducts] = useState<Record<string, Product>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paymentsOff, setPaymentsOff] = useState(Boolean((location.state as { paymentsOff?: boolean } | null)?.paymentsOff));

  const [missing, setMissing] = useState(false);
  const load = useCallback(
    () =>
      query<Order>("orders.get", { orderId }).then(setO, (e) => {
        // 订单不在当前账号下（常见于换了 Google 账号）：说清楚当前是哪个账号，而不是只报"出错了"
        if (e instanceof ApiError && e.code === "NOT_FOUND") setMissing(true);
        else setError(explain(e));
      }),
    [orderId], // eslint-disable-line react-hooks/exhaustive-deps
  );
  useEffect(() => {
    if (me) void load();
  }, [me, load]);

  // 从 Stripe 付完款回来（?paid=1）时，付款通知可能比买家晚到几秒：先显示"正在确认"，每 2 秒查一次，最多 1 分钟，
  // 这期间不显示"付款"按钮，免得买家以为没付成功又点一次
  const returning = Boolean(params.get("paid"));
  const [confirming, setConfirming] = useState(returning);
  useEffect(() => {
    if (!returning || !o) return;
    if (o.status !== "placed") {
      setConfirming(false);
      return;
    }
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started > 60_000) {
        setConfirming(false);
        clearInterval(timer);
        return;
      }
      void load();
    }, 2000);
    return () => clearInterval(timer);
  }, [returning, o?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  // 订单里只有规格编号，标题和图片从目录取
  useEffect(() => {
    if (!o) return;
    const ids = [...new Set(o.lines.map((l) => l.productId))];
    void Promise.all(ids.map((id) => query<Product>("catalog.getProduct", { productId: id, lang }).catch(() => null))).then((ps) =>
      setProducts(Object.fromEntries(ps.flatMap((p) => (p ? [[p.productId, p]] : [])))),
    );
  }, [o, lang]);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      if (e instanceof ApiError && e.code === "PAYMENTS_UNAVAILABLE") setPaymentsOff(true);
      else setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  async function pay() {
    setBusy(true);
    setError(null);
    try {
      const r = await command<{ url: string }>("payments.checkout", { orderId, lang });
      window.location.assign(r.url);
    } catch (e) {
      if (e instanceof ApiError && e.code === "PAYMENTS_UNAVAILABLE") setPaymentsOff(true);
      else setError(explain(e));
      setBusy(false);
    }
  }

  if (loading) return <p className="muted">{t("loading")}</p>;
  if (!me) return <Navigate to={`/signin?next=/orders/${orderId}`} replace />;
  if (!o && missing)
    return (
      <div className="stack">
        <p>{me.email ? t("order.notInAccount", { email: me.email }) : t("order.notInAccountPlain")}</p>
        <p>
          <Link to="/orders">{t("orders.title")}</Link>
        </p>
      </div>
    );
  if (!o) return <p className={error ? "error" : "muted"}>{error ?? t("loading")}</p>;

  const a = o.shipTo;
  const total = o.totals?.totalUsd ?? "0";
  const supplierName = (id: string) => Object.values(products).find((p) => p.supplier.supplierId === id)?.supplier.name ?? id;

  return (
    <>
      <Link to="/orders" className="crumb">
        {lang === "ar" ? "→" : "←"} {t("orders.title")}
      </Link>
      <div style={{ display: "flex", gap: "1rem", alignItems: "center", flexWrap: "wrap", marginBlockEnd: "1.25rem" }}>
        <h1>
          {t("order.title", { id: "" })}
          <span dir="ltr">{o.orderId}</span>
        </h1>
        <span className={`status ${o.status}`}>{t(`status.${o.status}` as MessageKey)}</span>
      </div>
      <div className="stack" style={{ marginBlockEnd: "1.5rem" }}>
        {params.get("paid") && o.status === "paid" && <p className="banner ok">{t("order.paidBanner")}</p>}
        {confirming && o.status === "placed" && <p className="banner">{t("order.confirmingPayment")}</p>}
        {paymentsOff && o.status === "placed" && <p className="banner">{t("order.paymentsOff")}</p>}
        {o.status === "cancelled" && <p className="banner">{t("order.cancelled")}</p>}
        {error && <p className="error">{error}</p>}
      </div>

      <div className="two">
        <div>
          <h2 className="visually-hidden">{t("order.items")}</h2>
          {o.shipping.map((s) => {
            const shipment = o.shipments.find((x) => x.supplierId === s.supplierId);
            return (
              <section className="group" key={s.supplierId}>
                <div className="group-head">
                  <span>{t("cart.from", { factory: supplierName(s.supplierId) })}</span>
                  <span>
                    {shipment ? (
                      <span dir="ltr">{t("order.tracking", { carrier: shipment.carrier, number: shipment.trackingNumber ?? "" })}</span>
                    ) : o.status === "paid" ? (
                      t("order.waitingShip")
                    ) : (
                      t("cart.route", { route: s.route ?? "", min: num(s.etaDays.min), max: num(s.etaDays.max) })
                    )}
                  </span>
                </div>
                {o.lines
                  .filter((l) => l.supplierId === s.supplierId)
                  .map((l) => {
                    const p = products[l.productId];
                    const sku = p?.skus.find((x) => x.skuId === l.skuId);
                    const img = (p?.media.find((m) => m.role === "image" && sku?.mediaIds.includes(m.mediaId)) ?? p?.media.find((m) => m.role === "image"))?.url;
                    return (
                      <div className="line" key={l.lineId}>
                        {img ? <img src={sized(img, 480)} alt="" /> : <span />}
                        <div className="what">
                          <Link to={`/p/${l.productId}?sku=${l.skuId}`}>{p?.title ?? l.skuId}</Link>
                          <span className="xs muted">
                            {sku && optionLabel(sku) ? `${optionLabel(sku)} · ` : ""}
                            {num(l.qty)} × {charged(l.unitPriceUsd)}
                          </span>
                        </div>
                        <span className="num">{charged(l.lineTotalUsd)}</span>
                      </div>
                    );
                  })}
              </section>
            );
          })}
          {a && (
            <section className="group">
              <h2 className="small muted" style={{ fontWeight: 400, marginBlockEnd: "0.5rem" }}>
                {t(o.status === "delivered" ? "order.addressDone" : "order.address")}
              </h2>
              <address className="address" dir="auto">
                {a.name}
                <br />
                {a.line1}
                {a.line2 ? `, ${a.line2}` : ""}
                <br />
                {[a.city, a.region, a.postalCode].filter(Boolean).join(", ")}
                <br />
                {t(`market.${o.market}` as MessageKey)}
              </address>
            </section>
          )}
        </div>
        <aside>
          <div className="summary">
            <dl>
              <div>
                <dt>{t("cart.items")}</dt>
                <dd>{charged(o.totals?.itemsUsd ?? "0")}</dd>
              </div>
              <div>
                <dt>{t("cart.shipping", { country: t(`market.${o.market}` as MessageKey) })}</dt>
                <dd>{charged(o.totals?.shippingUsd ?? "0")}</dd>
              </div>
              <div className="total">
                <dt>{t("cart.total")}</dt>
                <dd>{charged(total)}</dd>
              </div>
              {o.refunds.length > 0 && (
                <div className="refunded">
                  <dt>{t("order.refundedTotal")}</dt>
                  <dd>−{charged(o.refunds.reduce((n, r) => n + Number(r.amountUsd), 0).toFixed(2))}</dd>
                </div>
              )}
            </dl>
            <p className="xs muted">{t("orders.placed", { date: date(o.placedAt) })}</p>
            {o.status === "placed" && !confirming && (
              <>
                <button className="wide" onClick={() => void pay()} disabled={busy}>
                  {t("order.pay", { total: charged(total) })}
                </button>
                <button className="quiet wide" onClick={() => void act(() => command("orders.cancel", { orderId }))} disabled={busy}>
                  {t("order.cancel")}
                </button>
              </>
            )}
            {o.status === "shipped" && (
              <>
                <button className="wide" onClick={() => void act(() => command("orders.confirmDelivery", { orderId }))} disabled={busy}>
                  {t("order.received")}
                </button>
                <p className="xs muted">{t("order.receivedNote")}</p>
                {o.autoConfirmAt && <p className="xs muted">{t("order.autoConfirm", { date: date(o.autoConfirmAt) })}</p>}
              </>
            )}
            {o.status === "delivered" && (
              <p className="banner ok small" role="status">
                {t("order.deliveredNote")} <Link to="/account">{t("order.seeMaocoin")}</Link>
              </p>
            )}
          </div>
          <AfterSale o={o} onChange={load} />
        </aside>
      </div>
    </>
  );
}
