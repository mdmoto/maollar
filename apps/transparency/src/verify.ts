import { eventLeafHash, treeHeadMessage, type StoredEvent } from "@maollar/core";
import { merkleRoot } from "@maollar/shared";

/**
 * 在浏览器里核对一次锚定：不信任服务器算好的任何哈希。
 * 1. 下载前 treeSize 条公开事件，自己算每条的叶子哈希，再算 Merkle 根；
 * 2. 与锚定记录里的根哈希比较；
 * 3. Devnet 上直接问 Solana 节点，读出那笔交易的 Memo，比较里面的根哈希；
 * 4. 用公开的树头公钥核验最新签名树头。
 */
export type Step = { key: "download" | "root" | "chain" | "signature"; ok: boolean | null; detail: string };

const RPC = { devnet: "https://api.devnet.solana.com" } as Record<string, string>;
export const MAX_BROWSER_EVENTS = 20_000;

async function get<R>(api: string, op: string, params: Record<string, string | number>): Promise<R> {
  const r = await fetch(`${api}/v1/${op}?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}`);
  if (!r.ok) throw new Error(`${op} ${r.status}`);
  return (await r.json()) as R;
}

const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export async function verifyAnchor(
  api: string,
  anchor: { network: string; treeSize: number; rootHash: string; txSignature: string },
  key: { keyId: string | null; publicKey: string | null },
  onStep: (s: Step) => void,
) {
  // 1. 下载并逐条重算叶子哈希
  const leaves: string[] = [];
  for (let from = 0; from < anchor.treeSize; from += 100) {
    const { entries } = await get<{ entries: (StoredEvent & { leafHash: string })[] }>(api, "log.entries", { from, limit: Math.min(100, anchor.treeSize - from) });
    for (const e of entries) {
      const { leafHash: claimed, ...rest } = e;
      const mine = await eventLeafHash(rest);
      if (mine !== claimed) {
        onStep({ key: "download", ok: false, detail: `#${e.seq}` });
        return;
      }
      leaves.push(mine);
    }
  }
  onStep({ key: "download", ok: leaves.length === anchor.treeSize, detail: String(leaves.length) });

  // 2. 自己算的根哈希 = 锚定的根哈希
  const root = await merkleRoot(leaves);
  onStep({ key: "root", ok: root === anchor.rootHash, detail: root });

  // 3. 链上 Memo
  const rpc = RPC[anchor.network];
  if (!rpc) {
    onStep({ key: "chain", ok: null, detail: anchor.network });
  } else {
    try {
      const res = await fetch(rpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [anchor.txSignature, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }] }),
      });
      const body = (await res.json()) as { result?: { meta?: { logMessages?: string[] } } | null };
      const logs = body.result?.meta?.logMessages ?? [];
      const expected = `maomall:tree-head:v1:${anchor.treeSize}:${root}`;
      onStep({ key: "chain", ok: logs.some((l) => l.includes(expected)), detail: expected });
    } catch (e) {
      onStep({ key: "chain", ok: null, detail: String(e) });
    }
  }

  // 4. 最新签名树头
  if (!key.publicKey || !key.keyId) {
    onStep({ key: "signature", ok: null, detail: "" });
    return;
  }
  const head = await get<{ signed: { treeSize: number; rootHash: string; timestamp: string; keyId: string; signature: string } | null }>(api, "log.head", {});
  if (!head.signed) {
    onStep({ key: "signature", ok: null, detail: "" });
    return;
  }
  const pk = await crypto.subtle.importKey("raw", fromB64url(key.publicKey) as BufferSource, { name: "Ed25519" }, false, ["verify"]);
  const ok =
    head.signed.keyId === key.keyId &&
    (await crypto.subtle.verify("Ed25519", pk, fromB64url(head.signed.signature) as BufferSource, treeHeadMessage(head.signed) as BufferSource));
  onStep({ key: "signature", ok, detail: `${head.signed.keyId} · ${head.signed.treeSize}` });
}
