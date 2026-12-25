import { useEffect, useState, type FormEvent } from "react";
import { Link, Navigate, useNavigate } from "react-router";
import { ApiError, command, type Address } from "../api";
import { useCart } from "../cart";
import { DeliveryPicker } from "../components/DeliveryPicker";
import { Summary } from "../components/Summary";
import { useI18n } from "../i18n";
import type { MessageKey } from "../messages";
import { useSession } from "../session";
import { useDeliveryChoice, useQuote } from "../useQuote";

function rememberedEmail() {
  try {
    return localStorage.getItem("maollar.buyer.email") ?? "";
  } catch {
    return "";
  }
}

export function Checkout() {
  const { t, usd, charged, market, explain, lang } = useI18n();
  const { me, loading } = useSession();
  const { items, clear } = useCart();
  const navigate = useNavigate();
  const { picks, choose } = useDeliveryChoice(market);
  const { quote, problem, loading: quoting } = useQuote(items, market, picks);
  const [a, setA] = useState<Omit<Address, "country">>({ name: "", line1: "", line2: "", city: "", region: "", postalCode: "", phone: "", email: rememberedEmail() });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (problem) navigate("/cart", { replace: true });
  }, [problem]); // eslint-disable-line react-hooks/exhaustive-deps

  if (loading) return <p className="muted">{t("loading")}</p>;
  if (!me) return <Navigate to="/signin?next=/checkout" replace />;
  if (!items.length) return <Navigate to="/cart" replace />;

  const set = (k: keyof typeof a) => (e: React.ChangeEvent<HTMLInputElement>) => setA({ ...a, [k]: e.target.value });
  const clean = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);

  async function place(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    let orderId: string | null = null;
    try {
      const shipTo = Object.fromEntries(Object.entries({ ...a, country: market }).flatMap(([k, v]) => (clean(v) ? [[k, clean(v)]] : []))) as unknown as Address;
      // 按买家刚看到的报价下单：每个商家用页面上选中的线路，服务端重新算价
      const shipping = (quote?.shipping ?? []).flatMap((s) => (s.route ? [{ supplierId: s.supplierId, route: s.route }] : []));
      const r = await command<{ orderId: string }>("orders.place", { items: items.map((i) => ({ skuId: i.skuId, qty: i.qty })), shipTo, ...(shipping.length ? { shipping } : {}) });
      orderId = r.orderId;
      clear();
      const pay = await command<{ url: string }>("payments.checkout", { orderId, lang });
      window.location.assign(pay.url);
    } catch (err) {
      if (orderId) {
        // 订单已经建好：付款页暂时打不开时，带着提示去订单页
        navigate(`/orders/${orderId}`, { state: { paymentsOff: err instanceof ApiError && err.code === "PAYMENTS_UNAVAILABLE" } });
        return;
      }
      setError(explain(err));
      setBusy(false);
    }
  }

  const r = (k: string) => t(`checkout.${k}.${market}` as MessageKey);
  const suppliers = [...new Map(items.map((i) => [i.supplierId, i.supplierName])).entries()];
  return (
    <>
      <h1 className="page-title">{t("checkout.title")}</h1>
      <form className="two" onSubmit={place}>
        <div className="stack">
          <div className="fields">
            <div className="full">
              <label htmlFor="name">{t("checkout.name")}</label>
              <input id="name" autoComplete="shipping name" required value={a.name} onChange={set("name")} />
            </div>
            <div className="full">
              <label htmlFor="line1">{t("checkout.line1")}</label>
              <input id="line1" autoComplete="shipping address-line1" required value={a.line1} onChange={set("line1")} />
            </div>
            <div className="full">
              <label htmlFor="line2">{t("checkout.line2")}</label>
              <input id="line2" autoComplete="shipping address-line2" value={a.line2} onChange={set("line2")} />
            </div>
            <div>
              <label htmlFor="city">{t("checkout.city")}</label>
              <input id="city" autoComplete="shipping address-level2" required value={a.city} onChange={set("city")} />
            </div>
            <div>
              <label htmlFor="region">{r("region")}</label>
              <input id="region" autoComplete="shipping address-level1" value={a.region} onChange={set("region")} />
            </div>
            <div>
              <label htmlFor="postal">{r("postal")}</label>
              <input id="postal" autoComplete="shipping postal-code" dir="ltr" required={market !== "SA"} value={a.postalCode} onChange={set("postalCode")} />
            </div>
            <div>
              <label htmlFor="country">{t("checkout.country")}</label>
              <p id="country" style={{ minHeight: "2.75rem", display: "flex", alignItems: "center", gap: "0.75rem" }}>
                {t(`market.${market}` as MessageKey)}
                <Link to="/cart" className="small">
                  {t("checkout.change")}
                </Link>
              </p>
            </div>
            <div>
              <label htmlFor="phone">{t("checkout.phone")}</label>
              <input id="phone" type="tel" autoComplete="shipping tel" dir="ltr" required value={a.phone} onChange={set("phone")} />
            </div>
            <div>
              <label htmlFor="em">{t("checkout.email")}</label>
              <input id="em" type="email" autoComplete="email" dir="ltr" required value={a.email} onChange={set("email")} />
            </div>
          </div>
          {suppliers.map(([supplierId, name]) => (
            <DeliveryPicker
              key={supplierId}
              quote={quote}
              supplierId={supplierId}
              label={suppliers.length > 1 ? t("ship.speedFrom", { factory: name }) : undefined}
              choose={choose}
              disabled={quoting || busy}
            />
          ))}
          <p className="xs muted">{t("checkout.note")}</p>
        </div>
        <aside>
          <Summary quote={quote} market={market} loading={quoting}>
            <button className="wide" disabled={busy || !quote || quoting}>
              {busy ? t("checkout.placing") : t("checkout.place", { total: quote ? charged(quote.totals.totalUsd) : "" })}
            </button>
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
          </Summary>
        </aside>
      </form>
    </>
  );
}
