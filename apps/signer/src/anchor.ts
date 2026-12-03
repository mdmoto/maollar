import { latestTreeHead, logSize, signTreeHead, type Db } from "@maollar/core";
import { anchorMemo, domainKernel, listAnchors, recordAnchor } from "@maollar/domain";
import type { PayoutChain } from "./chain.js";

/**
 * 签名树头并锚定到链上（docs/03 审计；docs/07 B3）。
 * 1. 日志有新事件、且距上次签名超过 signEveryMs，就签一个新树头。
 * 2. 最新树头还没锚定、且距上次锚定超过 anchorEveryMs，就发一笔只带 Memo 的交易：
 *    maomall:tree-head:v1:{树大小}:{根哈希}
 *    签名先写进 anchor_attempts 再广播；确认后记 TreeHeadAnchored。过期没上链才重发。
 * 只用于 Devnet；主网锚定需负责人单独确认（AGENTS.md 第 7 条，调用方已检查网络）。
 */
export type AnchorConfig = {
  treeKey: { keyId: string; privateKey: CryptoKey };
  signEveryMs: number;
  anchorEveryMs: number;
};

const network = (chain: PayoutChain) => (chain.network === "devnet" ? "devnet" : "localnet");

export async function anchorTreeHead(db: Db, chain: PayoutChain, cfg: AnchorConfig, now = new Date()) {
  let head = await latestTreeHead(db);
  const size = await logSize(db);
  if (size > 0 && (!head || (size > head.treeSize && now.getTime() - Date.parse(head.timestamp) >= cfg.signEveryMs))) {
    head = await signTreeHead(db, cfg.treeKey, now);
  }
  if (!head || head.treeSize === 0) return { state: "empty" as const };

  const net = network(chain);
  const [last] = await listAnchors(db, 1, net);
  if (last && last.treeSize >= head.treeSize) return { state: "up-to-date" as const, treeSize: last.treeSize };
  if (last && now.getTime() - Date.parse(last.anchoredAt) < cfg.anchorEveryMs) return { state: "waiting" as const, treeSize: last.treeSize };

  const { rows } = await db.query<{ attempt: number; signature: string; last_valid_block_height: string }>(
    "SELECT attempt, signature, last_valid_block_height::text FROM anchor_attempts WHERE network = $1 AND tree_size = $2 ORDER BY attempt",
    [net, head.treeSize],
  );
  const prev = rows.at(-1);
  if (prev) {
    const st = await chain.status(prev.signature);
    if (st.state === "confirmed") {
      await recordAnchor(db, domainKernel, { network: net, treeSize: head.treeSize, rootHash: head.rootHash, txSignature: prev.signature });
      return { state: "anchored" as const, treeSize: head.treeSize, txSignature: prev.signature };
    }
    if (st.state === "unknown" && (await chain.blockHeight()) <= BigInt(prev.last_valid_block_height)) {
      return { state: "pending" as const, treeSize: head.treeSize };
    }
  }
  const p = await chain.prepareMemo(anchorMemo(head.treeSize, head.rootHash));
  await db.query(
    "INSERT INTO anchor_attempts (network, tree_size, attempt, signature, last_valid_block_height, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
    [net, head.treeSize, (prev?.attempt ?? 0) + 1, p.signature, String(p.lastValidBlockHeight), now.toISOString()],
  );
  try {
    await chain.send(p.wire);
  } catch (e) {
    console.warn(JSON.stringify({ job: "anchor", treeSize: head.treeSize, sendError: String(e) }));
  }
  return { state: "sent" as const, treeSize: head.treeSize, txSignature: p.signature };
}

/** 树头签名密钥：pkcs8 的 base64（与公开的 TREE_HEAD_PUBLIC_KEY 成对） */
export async function importTreeKey(pkcs8Base64: string) {
  const bytes = Uint8Array.from(atob(pkcs8Base64.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("pkcs8", bytes, { name: "Ed25519" }, false, ["sign"]);
}
