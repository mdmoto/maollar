import { useState } from "react";
import type { Price } from "../api";
import { allocateCents } from "../format";
import { useI18n } from "../i18n";

/** 价格拆分：出厂价 + 支付手续费 + 基金拨备 + 经营预算 + 平台利润 0 = 售价 */
export function Receipt({ price, title }: { price: Price; title?: boolean }) {
  const { t, usd, pct, num } = useI18n();
  const [exact, setExact] = useState(false);
  const fees = (Number(price.variableFeesUsd) + Number(price.fixedFeesUsd ?? 0)).toFixed(8);
  const parts = [price.costUsd, fees, price.fundReserveUsd, price.operatingBudgetUsd];
  const cents = allocateCents(parts, price.priceUsd);
  const show = (i: number) => (exact ? usd(parts[i]!, { exact: true }) : usd(cents[i]!));
  const cny = new Intl.NumberFormat("en-US", { style: "currency", currency: price.costCurrency, currencyDisplay: "narrowSymbol" }).format(Number(price.costAmount));

  return (
    <section className="working" aria-label={t("receipt.title", { price: usd(price.priceUsd) })}>
      {title !== false && <h2>{t("receipt.title", { price: usd(price.priceUsd) })}</h2>}
      <ol>
        <li>
          <span className="op" aria-hidden="true" />
          <span>{t("receipt.cost")}</span>
          <span className="amt">{show(0)}</span>
          <span className="note">{t("receipt.costNote", { amount: cny, rate: num(Number(price.usdRate), 4), currency: price.costCurrency })}</span>
        </li>
        <li>
          <span className="op" aria-hidden="true">+</span>
          <span>{t("receipt.fees")}</span>
          <span className="amt">{show(1)}</span>
          <span className="note">{t("receipt.feesNote", { pct: pct(price.variableFeeBps) })}</span>
        </li>
        <li>
          <span className="op" aria-hidden="true">+</span>
          <span>{t("receipt.fund")}</span>
          <span className="amt">{show(2)}</span>
          <span className="note">{t("receipt.fundNote", { pct: pct(price.fundRateBps) })}</span>
        </li>
        <li>
          <span className="op" aria-hidden="true">+</span>
          <span>{t("receipt.ops")}</span>
          <span className="amt">{show(3)}</span>
          <span className="note">{t("receipt.opsNote", { pct: pct(price.operatingRateBps) })}</span>
        </li>
        <li className="zero">
          <span className="op" aria-hidden="true">+</span>
          <span>{t("receipt.profit")}</span>
          <span className="amt">{exact ? usd(0, { exact: true }) : usd(0)}</span>
        </li>
        <li className="total">
          <span className="op" aria-hidden="true">=</span>
          <span>{t("receipt.total")}</span>
          <span className="amt">{usd(price.priceUsd)}</span>
        </li>
      </ol>
      <div className="foot">
        <span>{exact ? "" : t("receipt.rounded")}</span>
        <button type="button" className="link xs" onClick={() => setExact(!exact)}>
          {exact ? t("receipt.cents") : t("receipt.exact")}
        </button>
      </div>
    </section>
  );
}
