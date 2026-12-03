import type { Market, Quote } from "../api";
import { useI18n } from "../i18n";
import type { MessageKey } from "../messages";

export function Summary({ quote, market, loading, children }: { quote: Quote | null; market: Market; loading?: boolean; children?: React.ReactNode }) {
  const { t, usd } = useI18n();
  const dash = "—";
  return (
    <div className="summary" aria-busy={loading}>
      <dl>
        <div>
          <dt>{t("cart.items")}</dt>
          <dd>{quote ? usd(quote.totals.itemsUsd) : dash}</dd>
        </div>
        <div>
          <dt>{t("cart.shipping", { country: t(`market.${market}` as MessageKey) })}</dt>
          <dd>{quote ? usd(quote.totals.shippingUsd) : dash}</dd>
        </div>
        <div className="total">
          <dt>{t("cart.total")}</dt>
          <dd>{quote ? usd(quote.totals.totalUsd) : dash}</dd>
        </div>
      </dl>
      <p className="xs muted">{t("cart.duties")}</p>
      {children}
    </div>
  );
}
