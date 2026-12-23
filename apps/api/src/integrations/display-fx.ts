/**
 * 展示用汇率：买家端把美元价格折算成本地货币显示（只是参考，结账仍按美元收；AGENTS.md 第 3 条的
 * "支付时固定币种和汇率"由支付环节负责，与这里无关）。
 *
 * 来源沿用 0.9：配置了 Open Exchange Rates 的 app id（OER_APP_ID）就用它，否则用免费的
 * ExchangeRate-API 开放接口（open.er-api.com，每天更新一次，要求在页面上注明来源）。
 * 等 Stripe / Airwallex 开通后换成支付渠道的汇率（docs/07）。
 */
export const DISPLAY_CURRENCIES = ["USD", "THB", "SAR", "AED", "EUR", "GBP", "CNY"] as const;
export type DisplayCurrency = (typeof DISPLAY_CURRENCIES)[number];

export type DisplayRates = {
  /** 1 美元折合多少该货币（字符串小数） */
  rates: Partial<Record<DisplayCurrency, string>>;
  source: "openexchangerates" | "exchangerate-api";
  /** 来源方说明的汇率时间 */
  at: string;
};

export function displayRatesFetcher(cfg: { oerAppId?: string | undefined; fetch?: typeof fetch } = {}) {
  const http = cfg.fetch ?? fetch;
  return async function fetchRates(): Promise<DisplayRates> {
    const signal = AbortSignal.timeout(8000);
    if (cfg.oerAppId) {
      const res = await http(`https://openexchangerates.org/api/latest.json?app_id=${encodeURIComponent(cfg.oerAppId)}&base=USD`, { signal });
      if (!res.ok) throw new Error(`openexchangerates ${res.status}`);
      const body = (await res.json()) as { rates?: Record<string, number>; timestamp?: number };
      return { rates: pick(body.rates), source: "openexchangerates", at: new Date((body.timestamp ?? Date.now() / 1000) * 1000).toISOString() };
    }
    const res = await http("https://open.er-api.com/v6/latest/USD", { signal });
    if (!res.ok) throw new Error(`exchangerate-api ${res.status}`);
    const body = (await res.json()) as { result?: string; rates?: Record<string, number>; time_last_update_unix?: number };
    if (body.result !== "success") throw new Error("exchangerate-api: no rates");
    return { rates: pick(body.rates), source: "exchangerate-api", at: new Date((body.time_last_update_unix ?? Date.now() / 1000) * 1000).toISOString() };
  };
}

function pick(rates: Record<string, number> | undefined): DisplayRates["rates"] {
  const out: DisplayRates["rates"] = { USD: "1" };
  for (const c of DISPLAY_CURRENCIES) {
    const v = rates?.[c];
    if (c !== "USD" && typeof v === "number" && Number.isFinite(v) && v > 0) out[c] = String(v);
  }
  return out;
}
