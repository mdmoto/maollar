import { formatAmount, parseAmount } from "@maollar/shared";

/**
 * Airwallex 汇率（负责人 2026-12-03 选定 Airwallex 给供应商付人民币，成本汇率取付款渠道的汇率）。
 * 接口依据官方文档（2026-12-03 核对）：
 *   POST /api/v1/authentication/login（x-client-id、x-api-key）→ { token, expires_at }，令牌 30 分钟有效；
 *   GET  /api/v1/fx/rates/current?buy_currency=CNY&sell_currency=USD&buy_amount=10000
 *        → rate_details[{ level, buy_amount, sell_amount, rate }]。
 * 我们用 sell_amount / buy_amount 求"1 单位外币值多少美元"，不依赖货币对的报价方向。
 * 尚未用真实账号验证，先在沙盒跑通再切生产。
 */
export type AirwallexConfig = {
  clientId: string;
  apiKey: string;
  environment: "sandbox" | "production";
  fetch?: typeof fetch;
};

const BASE = { sandbox: "https://api.sandbox.airwallex.com", production: "https://api.airwallex.com" };
const QUOTE_UNITS = "10000";

export function airwallexFx(cfg: AirwallexConfig) {
  const http = cfg.fetch ?? fetch;
  const base = BASE[cfg.environment];
  let token: { value: string; expiresAt: number } | null = null;

  async function accessToken() {
    if (token && token.expiresAt - Date.now() > 60_000) return token.value;
    const res = await http(`${base}/api/v1/authentication/login`, {
      method: "POST",
      headers: { "x-client-id": cfg.clientId, "x-api-key": cfg.apiKey, "content-type": "application/json" },
    });
    if (!res.ok) throw new Error(`airwallex login failed: ${res.status}`);
    const body = (await res.json()) as { token: string; expires_at: string };
    token = { value: body.token, expiresAt: Date.parse(body.expires_at.replace(/\+0000$/, "Z")) || Date.now() + 25 * 60_000 };
    return token.value;
  }

  /** 1 单位 currency 折合多少美元（8 位小数）；失败时返回 null，由调用方报 FX_UNAVAILABLE */
  return async function rate(currency: string): Promise<{ usdRate: string; source: string; at: string } | null> {
    if (currency === "USD") return { usdRate: "1", source: "identity", at: new Date().toISOString() };
    try {
      const q = new URLSearchParams({ buy_currency: currency, sell_currency: "USD", buy_amount: QUOTE_UNITS });
      const res = await http(`${base}/api/v1/fx/rates/current?${q}`, { headers: { authorization: `Bearer ${await accessToken()}` } });
      if (!res.ok) return null;
      const body = (await res.json()) as {
        created_at?: string;
        rate_details?: { level?: string; buy_amount: number; sell_amount: number }[];
      };
      const d = body.rate_details?.find((x) => x.level === "CLIENT") ?? body.rate_details?.[0];
      if (!d || !(d.buy_amount > 0) || !(d.sell_amount > 0)) return null;
      const buy = parseAmount(Number(d.buy_amount).toFixed(8));
      const sell = parseAmount(Number(d.sell_amount).toFixed(8));
      // usdRate = sell / buy，四舍五入到 8 位小数
      const scaled = (sell * 10n ** 8n * 2n + buy) / (2n * buy);
      return {
        usdRate: formatAmount(scaled),
        source: `airwallex:${cfg.environment}`,
        at: body.created_at ? new Date(body.created_at.replace(/\+0000$/, "Z")).toISOString() : new Date().toISOString(),
      };
    } catch {
      return null;
    }
  };
}
