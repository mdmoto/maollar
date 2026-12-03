import { sha256Hex } from "@maollar/shared";

/** URL 安全的随机令牌（默认 32 字节）。 */
export function randomToken(bytes = 32): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...buf)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 6 位数字验证码，拒绝采样避免取模偏差。 */
export function randomDigits(length = 6): string {
  let out = "";
  while (out.length < length) {
    const [n] = crypto.getRandomValues(new Uint32Array(1));
    if (n === undefined || n >= 4_294_967_290) continue;
    out += String(n % 10);
  }
  return out;
}

export const hashSecret = (value: string) => sha256Hex(`maollar:${value}`);

/** 常量时间比较两个十六进制哈希。 */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
