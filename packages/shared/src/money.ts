/**
 * 金额一律用定点小数，绝不用浮点数。
 * 内部表示：bigint，单位为 10^-SCALE。USD 账本精度为 8 位小数。
 */
export const SCALE = 8;
const FACTOR = 10n ** BigInt(SCALE);

export type Amount = bigint;

/** "12.345" -> 1234500000n。超过 8 位小数直接报错，不静默截断。 */
export function parseAmount(text: string): Amount {
  const match = /^(-)?(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!match) throw new Error(`invalid amount: ${text}`);
  const [, sign, whole = "0", frac = ""] = match;
  if (frac.length > SCALE) throw new Error(`too many decimals: ${text}`);
  const value = BigInt(whole) * FACTOR + BigInt(frac.padEnd(SCALE, "0"));
  return sign ? -value : value;
}

/** 1234500000n -> "12.34500000" */
export function formatAmount(value: Amount): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / FACTOR;
  const frac = (abs % FACTOR).toString().padStart(SCALE, "0");
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

/**
 * 按比例计算（比例用基点 bps，1% = 100 bps），四舍五入到最小单位。
 * 例：applyBps(amount, 1000) 即 10%。
 */
export function applyBps(value: Amount, bps: number): Amount {
  if (!Number.isInteger(bps) || bps < 0) throw new Error(`invalid bps: ${bps}`);
  const product = value * BigInt(bps);
  const half = product >= 0n ? 5000n : -5000n;
  return (product + half) / 10000n;
}
