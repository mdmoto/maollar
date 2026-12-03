import { merkleRoot } from "@maollar/shared";
import type { Sql } from "./sql.js";
import { logSize, rootAt } from "./verify.js";

/**
 * 签名树头（借鉴证书透明日志的 STH）：平台用 Ed25519 私钥签名 {树大小, 根哈希, 时间}，
 * 定期生成并把根哈希锚定到 Solana。任何人可以用公开的公钥验证。
 */
export type TreeHead = { treeSize: number; rootHash: string; timestamp: string; keyId: string; signature: string };

export const treeHeadMessage = (h: Pick<TreeHead, "treeSize" | "rootHash" | "timestamp" | "keyId">) =>
  new TextEncoder().encode(`maollar-tree-head/v1\n${h.keyId}\n${h.treeSize}\n${h.rootHash}\n${h.timestamp}`);

const b64url = (b: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export async function signTreeHead(db: Sql, signer: { keyId: string; privateKey: CryptoKey }, now = new Date()) {
  const treeSize = await logSize(db);
  const rootHash = treeSize === 0 ? await merkleRoot([]) : await rootAt(db, treeSize);
  const head = { treeSize, rootHash, timestamp: now.toISOString(), keyId: signer.keyId };
  const signature = b64url(await crypto.subtle.sign("Ed25519", signer.privateKey, treeHeadMessage(head)));
  await db.query(
    "INSERT INTO tree_heads (tree_size, root_hash, signed_at, key_id, signature) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (tree_size) DO NOTHING",
    [treeSize, rootHash, head.timestamp, head.keyId, signature],
  );
  return latestTreeHead(db) as Promise<TreeHead>;
}

export async function latestTreeHead(db: Sql): Promise<TreeHead | null> {
  const { rows } = await db.query<Record<string, unknown>>(
    "SELECT * FROM tree_heads ORDER BY tree_size DESC LIMIT 1",
  );
  const r = rows[0];
  if (!r) return null;
  return {
    treeSize: Number(r.tree_size),
    rootHash: String(r.root_hash),
    timestamp: new Date(r.signed_at as string).toISOString(),
    keyId: String(r.key_id),
    signature: String(r.signature),
  };
}

export async function verifyTreeHead(publicKey: CryptoKey, head: TreeHead) {
  return crypto.subtle.verify("Ed25519", publicKey, fromB64url(head.signature), treeHeadMessage(head));
}
