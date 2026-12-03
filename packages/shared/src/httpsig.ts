/**
 * AI 调用签名：HTTP Message Signatures（RFC 9421）的一个子集 + Content-Digest（RFC 9530）。
 * 算法固定 Ed25519；签名覆盖方法、完整 URL 和请求体摘要；keyid 为授权凭证编号（mandateId）。
 * 客户端（AI）和服务端共用这里的签名基串构造，保证两边一致。
 */

const enc = new TextEncoder();

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function fromBase64(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

export const toBase64url = (bytes: Uint8Array) => toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Content-Digest: sha-256=:<base64>: */
export async function contentDigest(body: Uint8Array | string): Promise<string> {
  const data = typeof body === "string" ? enc.encode(body) : body;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource));
  return `sha-256=:${toBase64(digest)}:`;
}

export type SignatureParams = { components: string[]; created: number; keyid: string; alg: "ed25519"; expires?: number; nonce?: string };

export function serializeParams(p: SignatureParams): string {
  let s = `(${p.components.map((c) => `"${c}"`).join(" ")});created=${p.created}`;
  if (p.expires !== undefined) s += `;expires=${p.expires}`;
  if (p.nonce !== undefined) s += `;nonce="${p.nonce}"`;
  return `${s};keyid="${p.keyid}";alg="${p.alg}"`;
}

/** 解析 Signature-Input 中第一个签名标签 */
export function parseSignatureInput(header: string): { label: string; params: SignatureParams; raw: string } | null {
  const m = /^\s*([a-z0-9_-]+)=(\(([^)]*)\)(.*))\s*$/i.exec(header);
  if (!m) return null;
  const [, label, raw, list, rest] = m;
  const components = [...(list ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
  const param = (name: string) => new RegExp(`;${name}=("([^"]*)"|(\\d+))`).exec(rest ?? "");
  const created = param("created");
  const keyid = param("keyid");
  const alg = param("alg");
  const expires = param("expires");
  const nonce = param("nonce");
  if (!created?.[3] || !keyid?.[2] || alg?.[2] !== "ed25519") return null;
  const params: SignatureParams = { components, created: Number(created[3]), keyid: keyid[2], alg: "ed25519" };
  if (expires?.[3]) params.expires = Number(expires[3]);
  if (nonce?.[2]) params.nonce = nonce[2];
  return { label: label!, params, raw: raw! };
}

/** RFC 9421 §2.5 签名基串（只支持本系统用到的组件） */
export function signatureBase(
  req: { method: string; url: string; headers: { get(name: string): string | null } },
  params: SignatureParams,
  rawParams = serializeParams(params),
): string {
  const lines = params.components.map((c) => {
    let value: string | null;
    if (c === "@method") value = req.method.toUpperCase();
    else if (c === "@target-uri") value = req.url;
    else if (c === "@authority") value = new URL(req.url).host.toLowerCase();
    else if (c === "@path") value = new URL(req.url).pathname;
    else if (c === "@query") value = new URL(req.url).search || "?";
    else if (c.startsWith("@")) throw new Error(`unsupported component ${c}`);
    else value = req.headers.get(c);
    if (value === null) throw new Error(`missing component ${c}`);
    return `"${c}": ${value.trim()}`;
  });
  lines.push(`"@signature-params": ${rawParams}`);
  return lines.join("\n");
}

/**
 * 给请求签名（AI 客户端用）。返回需要附加的请求头。
 * privateKey：Ed25519 私钥（WebCrypto CryptoKey）；keyid：授权凭证编号。
 */
export async function signRequest(
  req: { method: string; url: string; body?: string | Uint8Array },
  privateKey: CryptoKey,
  keyid: string,
  now = Math.floor(Date.now() / 1000),
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  const components = ["@method", "@target-uri"];
  if (req.body !== undefined && req.body.length > 0) {
    headers["content-digest"] = await contentDigest(req.body);
    components.push("content-digest");
  }
  const params: SignatureParams = { components, created: now, keyid, alg: "ed25519" };
  const base = signatureBase({ method: req.method, url: req.url, headers: { get: (n) => headers[n.toLowerCase()] ?? null } }, params);
  const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, enc.encode(base)));
  headers["signature-input"] = `sig1=${serializeParams(params)}`;
  headers["signature"] = `sig1=:${toBase64(sig)}:`;
  return headers;
}
