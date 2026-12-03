/**
 * Solana 地址与 Sign-In With Solana（SIWS）消息。
 * 绑定收币地址时，用户的钱包只签一段文字，证明地址属于他；签文字不会转走任何资产。
 */

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const INDEX = new Map([...ALPHABET].map((c, i) => [c, i]));

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits: number[] = [];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i]! << 8;
      digits[i] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  return "1".repeat(zeros) + digits.reverse().map((d) => ALPHABET[d]).join("");
}

export function base58Decode(text: string): Uint8Array {
  let zeros = 0;
  while (zeros < text.length && text[zeros] === "1") zeros++;
  const bytes: number[] = [];
  for (const ch of text) {
    const v = INDEX.get(ch);
    if (v === undefined) throw new Error("invalid base58 character");
    let carry = v;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i]! * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  return new Uint8Array([...new Array<number>(zeros).fill(0), ...bytes.reverse()]);
}

/** 32 字节的 base58 公钥 */
export function isSolanaAddress(text: string): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) return false;
  try {
    return base58Decode(text).length === 32;
  } catch {
    return false;
  }
}

export async function verifyEd25519(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): Promise<boolean> {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  try {
    const key = await crypto.subtle.importKey("raw", publicKey as BufferSource, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, signature as BufferSource, message as BufferSource);
  } catch {
    return false;
  }
}

export type SiwsFields = {
  domain: string;
  address: string;
  statement?: string;
  uri?: string;
  version?: string;
  chainId?: string;
  nonce?: string;
  issuedAt?: string;
  expirationTime?: string;
};

const FIELD_NAMES: Array<[keyof SiwsFields, string]> = [
  ["uri", "URI"],
  ["version", "Version"],
  ["chainId", "Chain ID"],
  ["nonce", "Nonce"],
  ["issuedAt", "Issued At"],
  ["expirationTime", "Expiration Time"],
];

/** 按 SIWS 规范（CAIP-122 文本格式）生成消息，钱包不支持 signIn 时用 signMessage 签这段文字 */
export function siwsMessage(f: SiwsFields): string {
  let text = `${f.domain} wants you to sign in with your Solana account:\n${f.address}`;
  if (f.statement) text += `\n\n${f.statement}`;
  const lines = FIELD_NAMES.filter(([k]) => f[k]).map(([k, label]) => `${label}: ${f[k]}`);
  if (lines.length) text += `\n\n${lines.join("\n")}`;
  return text;
}

/** 解析钱包签过的 SIWS 文字；格式不对返回 null */
export function parseSiwsMessage(text: string): SiwsFields | null {
  const lines = text.split("\n");
  const head = /^(\S+) wants you to sign in with your Solana account:$/.exec(lines[0] ?? "");
  const address = lines[1] ?? "";
  if (!head || !isSolanaAddress(address)) return null;
  const out: SiwsFields = { domain: head[1]!, address };
  let i = 2;
  if (lines[i] === "" && lines[i + 1] !== undefined && !FIELD_NAMES.some(([, l]) => lines[i + 1]!.startsWith(`${l}: `))) {
    out.statement = lines[i + 1]!;
    i += 2;
  }
  if (lines[i] === "") i++;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    const f = FIELD_NAMES.find(([, l]) => line.startsWith(`${l}: `));
    if (!f) return null;
    out[f[0]] = line.slice(f[1].length + 2);
  }
  return out;
}
