import { sized } from "../format";
import { Link, useNavigate } from "react-router";
import { REFERENCE_ROUTE } from "../api";
import { useCart, type CartItem } from "../cart";
import { DeliveryPicker } from "../components/DeliveryPicker";
import { Stepper } from "../components/Stepper";
import { Summary } from "../components/Summary";
import { useI18n } from "../i18n";
import type { MessageKey } from "../messages";
import { useSession } from "../session";
import { useDeliveryChoice, useQuote } from "../useQuote";

export function Cart() {
  const { t, usd, num, market, explain } = useI18n();
  const { items, setQty, remove } = useCart();
  const { me } = useSession();
  const navigate = useNavigate();
  const { picks, choose } = useDeliveryChoice(market);
  const { quote, problem, loading } = useQuote(items, market, picks);
  const country = t(`market.${market}` as MessageKey);

  if (!items.length)
    return (
      <div className="empty">
        <h1>{t("cart.title")}</h1>
        <p className="muted">{t("cart.empty")}</p>
        <Link className="button" to="/">
          {t("cart.browse")}
        </Link>
      </div>
    );

  const groups = new Map<string, CartItem[]>();
  for (const i of items) groups.set(i.supplierId, [...(groups.get(i.supplierId) ?? []), i]);

  return (
    <>
      <h1 className="page-title">{t("cart.title")}</h1>
      <div className="two">
        <div>
          {[...groups].map(([supplierId, list]) => {
            const ship = quote?.shipping.find((s) => s.supplierId === supplierId);
            const noShip = problem?.kind === "noShip" && problem.supplierId === supplierId;
            return (
              <section className="group" key={supplierId}>
                <div className="group-head">
                  <span>{t("cart.from", { factory: list[0]!.supplierName })}</span>
                  {ship && (
                    <span className="num">
                      {t("cart.route", { route: ship.route ?? "", min: num(ship.etaDays.min), max: num(ship.etaDays.max) })} · {usd(ship.priceUsd)}
                      {ship.route === REFERENCE_ROUTE && <span className="xs muted"> · {t("ship.estimatedTag")}</span>}
                    </span>
                  )}
                </div>
                <DeliveryPicker quote={quote} supplierId={supplierId} choose={choose} disabled={loading} />
                {noShip && <p className="banner small">{t("cart.noShip", { factory: list[0]!.supplierName, country })}</p>}
                {list.map((i) => {
                  const line = quote?.lines.find((l) => l.skuId === i.skuId);
                  const moqIssue = problem?.kind === "moq" && problem.skuId === i.skuId;
                  return (
                    <div className="line" key={i.skuId}>
                      {i.image ? <img src={sized(i.image, 480)} alt="" /> : <span />}
                      <div className="what">
                        <Link to={`/p/${i.productId}?sku=${i.skuId}`}>{i.title}</Link>
                        {i.option && <span className="xs muted">{i.option}</span>}
                        <div className="controls">
                          <Stepper value={i.qty} min={i.moq} onChange={(n) => setQty(i.skuId, n)} />
                          <button type="button" className="link small" onClick={() => remove(i.skuId)}>
                            {t("cart.remove")}
                          </button>
                        </div>
                        {moqIssue && <p className="error">{t("cart.moq", { n: num(problem.moq) })}</p>}
                      </div>
                      <span className="num">{line ? usd(line.lineTotalUsd) : ""}</span>
                    </div>
                  );
                })}
              </section>
            );
          })}
          {problem?.kind === "other" && <p className="error">{explain(problem.error)}</p>}
        </div>
        <aside>
          <Summary quote={quote} market={market} loading={loading}>
            <button type="button" className="wide" disabled={!quote || loading} onClick={() => navigate(me ? "/checkout" : "/signin?next=/checkout")}>
              {t("cart.checkout")}
            </button>
          </Summary>
        </aside>
      </div>
    </>
  );
}
