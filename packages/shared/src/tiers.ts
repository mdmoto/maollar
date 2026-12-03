import { formatAmount, parseAmount, SCALE, type Amount } from "./money.js";

/**
 * 发行档位与基金拨备（与 ~/Desktop/whitepaper/定稿测算表1.xlsx 核对一致，2026-12-03）：
 *
 * - 档位 n（n ≥ 1）服务累计 Eligible GMV 区间 [G(n−1), G(n))，单位 10 万美元。
 *   G(0)=0, G(1)=1, G(2)=2，之后 G(n)=G(n−1)+G(n−2)：0, 1, 2, 3, 5, 8, 13, 21 …
 * - 档位 n 的基金拨备率 = 10% − 0.2% × (n−1)，最低 0.8%。
 * - 每个档位固定发行 1 亿 MAO；档位 0 为创世档（1 亿，团队持有，不对应销售区间）。
 */
export const FUND_RATE_START_BPS = 1000; // 10%
export const FUND_RATE_STEP_BPS = 20; // 0.2%
export const FUND_RATE_FLOOR_BPS = 80; // 0.8%
export const OPERATING_BUDGET_BPS = 500; // 5%
export const MAO_PER_TIER = 100_000_000n;
export const TIER_UNIT_USD = 100_000n;

const FACTOR = 10n ** BigInt(SCALE);

export function fundRateBps(tierIndex: number): number {
  if (!Number.isInteger(tierIndex) || tierIndex < 1) {
    throw new Error(`tier index must be an integer >= 1, got ${tierIndex}`);
  }
  const rate = FUND_RATE_START_BPS - (tierIndex - 1) * FUND_RATE_STEP_BPS;
  return Math.max(rate, FUND_RATE_FLOOR_BPS);
}

/** 档位 n 的上界 G(n)（定点金额，USD）。 */
export function tierUpperBound(n: number): Amount {
  if (!Number.isInteger(n) || n < 0) throw new Error("tier must be >= 0");
  let a = 0n;
  let b = 1n;
  if (n === 0) return 0n;
  if (n === 1) return TIER_UNIT_USD * FACTOR;
  // G(1)=1, G(2)=2
  a = 1n;
  b = 2n;
  for (let i = 2; i < n; i++) [a, b] = [b, a + b];
  return b * TIER_UNIT_USD * FACTOR;
}

/** 累计 GMV 为 progress 时所处的档位（progress 落在 [G(n−1), G(n)) 内即为 n）。 */
export function tierAt(progress: Amount): number {
  if (progress < 0n) throw new Error("progress cannot be negative");
  let n = 1;
  while (progress >= tierUpperBound(n)) n++;
  return n;
}

export type FundSegment = { tierIndex: number; amountUsd: string; fundUsd: string };

/**
 * 一笔 Capture 的基金拨备，按档位分段计算。
 *
 * - deficit：此前退款形成的 GMV 缺口，Capture 先填缺口；填缺口的部分不推进进度，按当前档位费率拨备。
 * - 其余部分从 progress 起推进进度，跨档位时分段，每段用所在档位的费率。
 * 每段拨备向下取整到 0.00000001 USD，余数留在经营预算。
 */
export function allocateFund(progressUsd: string, deficitUsd: string, amountUsd: string) {
  const progress = parseAmount(progressUsd);
  const deficit = parseAmount(deficitUsd);
  let remaining = parseAmount(amountUsd);
  if (remaining <= 0n) throw new Error("amount must be positive");
  if (progress < 0n || deficit < 0n) throw new Error("progress and deficit cannot be negative");

  const segments: FundSegment[] = [];
  const push = (tierIndex: number, amount: Amount) => {
    const fund = (amount * BigInt(fundRateBps(tierIndex))) / 10000n;
    segments.push({ tierIndex, amountUsd: formatAmount(amount), fundUsd: formatAmount(fund) });
  };

  const fill = remaining < deficit ? remaining : deficit;
  if (fill > 0n) {
    push(tierAt(progress), fill);
    remaining -= fill;
  }
  let cursor = progress;
  while (remaining > 0n) {
    const tier = tierAt(cursor);
    const room = tierUpperBound(tier) - cursor;
    const take = remaining < room ? remaining : room;
    push(tier, take);
    cursor += take;
    remaining -= take;
  }
  const fundTotal = segments.reduce((sum, s) => sum + parseAmount(s.fundUsd), 0n);
  return {
    segments,
    fundUsd: formatAmount(fundTotal),
    newProgressUsd: formatAmount(cursor),
    newDeficitUsd: formatAmount(deficit - fill),
    /** 本次推进新进入的档位（需要触发发行）：首笔 GMV 触发档位 1；越过 G(n−1) 触发档位 n */
    tiersReached: tiersCrossed(progress, cursor),
  };
}

function tiersCrossed(before: Amount, after: Amount): number[] {
  const out: number[] = [];
  if (before === 0n && after > 0n) out.push(1);
  for (let n = 2; tierUpperBound(n - 1) <= after; n++) {
    if (before < tierUpperBound(n - 1)) out.push(n);
  }
  return out;
}

/** 退款或拒付：已发生的进度不回滚，金额记入缺口。 */
export function applyReversal(deficitUsd: string, amountUsd: string) {
  const amount = parseAmount(amountUsd);
  if (amount <= 0n) throw new Error("amount must be positive");
  return { newDeficitUsd: formatAmount(parseAmount(deficitUsd) + amount) };
}

/** 档位 n 每 1 USD Eligible GMV 的 Maocoin 奖励 = 1 亿 / 档位宽度（向下取整到 8 位小数） */
export function maocoinPerUsd(n: number): string {
  const width = tierUpperBound(n) - tierUpperBound(n - 1);
  return formatAmount((MAO_PER_TIER * FACTOR * FACTOR) / width);
}
