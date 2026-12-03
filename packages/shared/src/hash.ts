/**
 * 哈希链工具。所有只追加表的 hash = sha256(规范化 JSON)，规范化 JSON 中包含 prevHash。
 * 使用 WebCrypto，Workers、浏览器和 Node 22 都能运行，任何人都可以用同样的规则重算。
 */
export const GENESIS_HASH = "0".repeat(64);

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** 键按字典序排列、无多余空白的 JSON；数字必须是安全整数，金额请用字符串。 */
export function canonicalJson(value: Json): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error(`non-integer number in canonical JSON: ${value}`);
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k] as Json)}`).join(",")}}`;
}

export async function sha256Hex(input: string | ArrayBuffer | Uint8Array): Promise<string> {
  const data = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function chainHash(prevHash: string, record: { [key: string]: Json }): Promise<string> {
  return sha256Hex(canonicalJson({ ...record, prevHash }));
}

export type { Json };
