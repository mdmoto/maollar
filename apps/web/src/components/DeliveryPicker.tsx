import type { Quote } from "../api";
import { useI18n } from "../i18n";
import type { MessageKey } from "../messages";

/**
 * 一个商家的配送速度：只有一条线路时不显示。
 * 价格和天数都来自服务端报价，选完重新报价，下单按选中的线路收费。
 */
export function DeliveryPicker({
  quote,
  supplierId,
  label,
  choose,
  disabled,
}: {
  quote: Quote | null;
  supplierId: string;
  label?: string | undefined;
  choose: (supplierId: string, route: string) => void;
  disabled?: boolean | undefined;
}) {
  const { t, usd, num } = useI18n();
  const options = quote?.shippingOptions?.find((s) => s.supplierId === supplierId)?.options ?? [];
  if (options.length < 2) return null;
  const current = quote?.shipping.find((s) => s.supplierId === supplierId)?.route;
  const cheapest = Number(options[0]!.priceUsd);
  return (
    <fieldset className="delivery" disabled={disabled}>
      <legend>{label ?? t("ship.speed")}</legend>
      {options.map((o) => {
        const extra = Number(o.priceUsd) - cheapest;
        return (
          <label key={o.route} className={o.route === current ? "on" : undefined}>
            <input type="radio" name={`delivery-${supplierId}`} checked={o.route === current} onChange={() => choose(supplierId, o.route)} />
            <span className="tier">{t(`ship.tier.${o.tier}` as MessageKey)}</span>
            <span className="days num">{t("cart.route", { route: "", min: num(o.etaDays.min), max: num(o.etaDays.max) })}</span>
            <span className="price num">{extra > 0.004 ? t("ship.extra", { amount: usd(extra.toFixed(2)) }) : usd(o.priceUsd)}</span>
          </label>
        );
      })}
    </fieldset>
  );
}
