/**
 * 基金拨备率：从 10% 起，每个档位下调 0.2%，最低 0.8%。
 * 档位从 1 开始（index 0 为创世档，不对应销售区间）。
 * 档位的 GMV 门槛来自斐波那契里程碑表，待从定稿测算表导入后补全。
 */
export const FUND_RATE_START_BPS = 1000; // 10%
export const FUND_RATE_STEP_BPS = 20; // 0.2%
export const FUND_RATE_FLOOR_BPS = 80; // 0.8%
export const OPERATING_BUDGET_BPS = 500; // 5%
export const MAO_PER_TIER = 100_000_000n;

export function fundRateBps(tierIndex: number): number {
  if (!Number.isInteger(tierIndex) || tierIndex < 1) {
    throw new Error(`tier index must be an integer >= 1, got ${tierIndex}`);
  }
  const rate = FUND_RATE_START_BPS - (tierIndex - 1) * FUND_RATE_STEP_BPS;
  return Math.max(rate, FUND_RATE_FLOOR_BPS);
}
