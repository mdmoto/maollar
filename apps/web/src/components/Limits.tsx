import { useI18n } from "../i18n";

export type LimitValues = { perOrderUsd: string; totalUsd: string };

/** AI 的额度：单笔上限、累计上限，都可以不填 */
export function LimitsFields({ value, onChange }: { value: LimitValues; onChange(v: LimitValues): void }) {
  const { t } = useI18n();
  const money = (s: string) => s.replace(/[^\d.]/g, "").replace(/^(\d*\.\d{0,2}).*$/, "$1");
  return (
    <fieldset className="limits">
      <legend>{t("limits.legend")}</legend>
      <div className="fields">
        <div>
          <label htmlFor="lim-order">{t("limits.perOrder")}</label>
          <input id="lim-order" inputMode="decimal" dir="ltr" value={value.perOrderUsd} onChange={(e) => onChange({ ...value, perOrderUsd: money(e.target.value) })} />
        </div>
        <div>
          <label htmlFor="lim-total">{t("limits.total")}</label>
          <input id="lim-total" inputMode="decimal" dir="ltr" value={value.totalUsd} onChange={(e) => onChange({ ...value, totalUsd: money(e.target.value) })} />
        </div>
      </div>
      <p className="xs muted">{t("limits.note")}</p>
    </fieldset>
  );
}

/** 只把填了的字段发给服务器 */
export function limitsInput(v: LimitValues) {
  const out: { perOrderUsd?: string; totalUsd?: string } = {};
  if (/^\d+(\.\d{1,2})?$/.test(v.perOrderUsd)) out.perOrderUsd = v.perOrderUsd;
  if (/^\d+(\.\d{1,2})?$/.test(v.totalUsd)) out.totalUsd = v.totalUsd;
  return Object.keys(out).length ? out : undefined;
}
