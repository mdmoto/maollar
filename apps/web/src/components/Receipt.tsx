import { useState } from "react";
import type { Price } from "../api";
import { allocateCents } from "../format";
import { useI18n } from "../i18n";

/** 运费（单件、最便宜的线路）：给了就接在售价后面，算出买家实际付的钱 */
export type ReceiptShipping = { priceUsd: string; country: string; mode: string; estimated?: boolean | undefined };

/**
 * 价格拆分：出厂价 + 支付手续费 + 基金拨备 + 经营预算 + 平台利润 0 = 售价；
 * 有运费时再 + 运费 = 买家实际支付（单件）。
 */
export function Receipt({ price, title, shipping }: { price: Price; title?: boolean; shipping?: ReceiptShipping | null | undefined }) {
  const { t, usd, pct, num } = useI18n();
  const [exact, setExact] = useState(false);
  const fees = (Number(price.variableFeesUsd) + Number(price.fixedFeesUsd ?? 0)).toFixed(8);
  const parts = [price.costUsd, fees, price.fundReserveUsd, price.operatingBudgetUsd];
  const cents = allocateCents(parts, price.priceUsd);
  const show = (i: number) => (exact ? usd(parts[i]!, { exact: true }) : usd(cents[i]!));
  const payUsd = shipping ? (Number(price.priceUsd) + Number(shipping.priceUsd)).toFixed(2) : price.priceUsd;
  const cny = new Intl.NumberFormat("en-US", { style: "currency", currency: price.costCurrency, currencyDisplay: "narrowSymbol" }).format(Number(price.costAmount));

  return (
    <section className="working" aria-label={t("receipt.title", { price: usd(payUsd) })}>
      {title !== false && <h2>{t("receipt.title", { price: usd(payUsd) })}</h2>}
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
        <li className={shipping ? "subtotal" : "total"}>
          <span className="op" aria-hidden="true">=</span>
          <span>{shipping ? t("receipt.subtotal") : t("receipt.total")}</span>
          <span className="amt">{usd(price.priceUsd)}</span>
        </li>
        {shipping && (
          <>
            <li>
              <span className="op" aria-hidden="true">+</span>
              <span>{t("receipt.shipping", { country: shipping.country })}</span>
              <span className="amt">{usd(shipping.priceUsd)}</span>
              <span className="note">
                {shipping.mode === "platform" ? t("receipt.shippingPlatform") : t("receipt.shippingSupplier")}
                {shipping.estimated ? ` ${t("ship.estimatedTag")}` : ""}
              </span>
            </li>
            <li className="total">
              <span className="op" aria-hidden="true">=</span>
              <span>{t("receipt.pay")}</span>
              <span className="amt">{usd(payUsd)}</span>
              <span className="note">{t("receipt.payNote")}</span>
            </li>
          </>
        )}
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
