import { formatAmount, parseAmount, SCALE, type Amount } from "./money.js";

const FACTOR = 10n ** BigInt(SCALE);
const CENT = 10n ** BigInt(SCALE - 2);

/**
 * 零利润定价。
 *
 * 售价 P 满足：P = 成本 + 固定费用 + P × (基金率 + 经营预算率 + 变动费用率)
 * 即 P = (成本 + 固定费用) / (1 − 各比例之和)，再向上取整到 0.01 美元。
 *
 * 向上取整产生的不足 1 美分的差额计入经营预算（breakdown.operatingBudgetUsd），
 * 不形成平台利润：platformProfitUsd 恒为 0，且各分项之和严格等于售价。
 */
export type PriceInput = {
  costUsd: string;
  fixedFeesUsd: string;
  /** 与售价成比例的费用，例如支付手续费估算，单位 bps */
  variableFeeBps: number;
  fundRateBps: number;
  operatingRateBps: number;
};

export type PriceBreakdown = {
  priceUsd: string;
  costUsd: string;
  fixedFeesUsd: string;
  variableFeesUsd: string;
  fundReserveUsd: string;
  operatingBudgetUsd: string;
  platformProfitUsd: "0.00000000";
};

function ceilDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new Error("division by non-positive");
  return a >= 0n ? (a + b - 1n) / b : -((-a) / b);
}

function bpsOf(value: Amount, bps: number): Amount {
  return (value * BigInt(bps)) / 10000n; // 向下取整，余数留在经营预算里
}

export function computeZeroProfitPrice(input: PriceInput): PriceBreakdown {
  for (const [name, bps] of [
    ["variableFeeBps", input.variableFeeBps],
    ["fundRateBps", input.fundRateBps],
    ["operatingRateBps", input.operatingRateBps],
  ] as const) {
    if (!Number.isInteger(bps) || bps < 0) throw new Error(`invalid ${name}: ${bps}`);
  }
  const totalBps = input.variableFeeBps + input.fundRateBps + input.operatingRateBps;
  if (totalBps >= 10000) throw new Error("total rate must be below 100%");

  const cost = parseAmount(input.costUsd);
  const fixed = parseAmount(input.fixedFeesUsd);
  if (cost <= 0n) throw new Error("cost must be positive");
  if (fixed < 0n) throw new Error("fixed fees cannot be negative");

  const exact = ceilDiv((cost + fixed) * 10000n, BigInt(10000 - totalBps));
  const price = ceilDiv(exact, CENT) * CENT;

  const variable = bpsOf(price, input.variableFeeBps);
  const fund = bpsOf(price, input.fundRateBps);
  const operating = price - cost - fixed - variable - fund;
  if (operating < bpsOf(price, input.operatingRateBps)) {
    throw new Error("internal pricing error: operating budget below its rate");
  }

  return {
    priceUsd: formatAmount(price),
    costUsd: formatAmount(cost),
    fixedFeesUsd: formatAmount(fixed),
    variableFeesUsd: formatAmount(variable),
    fundReserveUsd: formatAmount(fund),
    operatingBudgetUsd: formatAmount(operating),
    platformProfitUsd: "0.00000000",
  };
}

/** 原币种金额 × 汇率 → USD，四舍五入到 8 位小数。 */
export function convertToUsd(amount: string, rateToUsd: string): string {
  const a = parseAmount(amount);
  const r = parseAmount(rateToUsd);
  if (r <= 0n) throw new Error("rate must be positive");
  const product = a * r;
  const half = FACTOR / 2n;
  return formatAmount((product + (product >= 0n ? half : -half)) / FACTOR);
}
