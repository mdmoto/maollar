import { computeZeroProfitPrice, formatAmount, fundRateBps, maocoinPerUsd, tierUpperBound } from "@maollar/shared";

/**
 * 页面上所有数字都用商城真实的规则现算（packages/shared），不是写死的。
 */
const toNumber = (s: string) => Number(s);

// 演示订单：出厂价 10 美元，第 1 档，刷卡 2.9% + 0.30
const p = computeZeroProfitPrice({ costUsd: "10.00", fixedFeesUsd: "0.30", variableFeeBps: 290, fundRateBps: fundRateBps(1), operatingRateBps: 500 });
const cents = (v: number) => Math.round(v * 100 + 1e-9);
const total = cents(toNumber(p.priceUsd));
const factory = cents(toNumber(p.costUsd));
const card = cents(toNumber(p.fixedFeesUsd) + toNumber(p.variableFeesUsd));
// 基金拨备按定价公式向下取整（与账本一致），显示到分也向下取
const fund = Math.floor(toNumber(p.fundReserveUsd) * 100 + 1e-9);
// 展示到分时让各项相加正好等于售价，差额并入经营预算
const ops = total - factory - card - fund;

export const DEMO = {
  factory,
  card,
  fund,
  ops,
  profit: 0,
  price: total,
  shipping: 427,
  maocoin: Math.floor((total / 100) * toNumber(maocoinPerUsd(1))),
};

export const usd = (c: number) => `$${(c / 100).toFixed(2)}`;

/** 斐波那契里程碑：每 1 美元得到的猫币 */
export const REWARDS = Array.from({ length: 12 }, (_, i) => {
  const n = i + 1;
  return { tier: n, upToUsd: Number(formatAmount(tierUpperBound(n))), perUsd: toNumber(maocoinPerUsd(n)) };
});

/** 销售额到每个里程碑时，猫刀基金按拨备比例累计的金额（不含投资收益） */
export const FUND = (() => {
  const out: { tier: number; gmvUsd: number; fundUsd: number }[] = [{ tier: 0, gmvUsd: 0, fundUsd: 0 }];
  let acc = 0;
  for (let n = 1; n <= 16; n++) {
    const width = Number(formatAmount(tierUpperBound(n) - tierUpperBound(n - 1)));
    acc += (width * fundRateBps(n)) / 10_000;
    out.push({ tier: n, gmvUsd: Number(formatAmount(tierUpperBound(n))), fundUsd: acc });
  }
  return out;
})();

export function compactUsd(v: number, lang: "en" | "zh") {
  if (lang === "zh") {
    if (v >= 1e8) return `${+(v / 1e8).toFixed(1)} 亿`;
    if (v >= 1e4) return `${+(v / 1e4).toFixed(v >= 1e6 ? 0 : 1)} 万`;
    return String(Math.round(v));
  }
  if (v >= 1e9) return `$${+(v / 1e9).toFixed(1)}B`;
  if (v >= 1e6) return `$${+(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `$${+(v / 1e3).toFixed(0)}K`;
  return `$${Math.round(v)}`;
}
