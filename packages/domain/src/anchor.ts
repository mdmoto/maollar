import type { Actor, Db, Projector, Sql } from "@maollar/core";
import { z } from "zod";
import { eventInput } from "./common.js";
import type { DomainKernel } from "./kernel.js";

/**
 * 树头锚定（docs/03 审计、docs/06 §4）：签名树头的根哈希写进 Solana 的 Memo 交易，
 * 写成功后记一条 TreeHeadAnchored。任何人可以：
 *   1. 用 log.entries 下载前 treeSize 条事件，自己算出根哈希；
 *   2. 在链上找到这笔交易，读出 Memo 里的根哈希，两者应当一致。
 * 同一网络、同一树大小只记一次（流 anchor/{network}:{treeSize} 的版本 0）。
 */
export const ANCHOR_STREAM = "anchor";

export const anchorEvents = {
  TreeHeadAnchored: z
    .object({
      network: z.enum(["devnet", "localnet"]),
      treeSize: z.number().int().min(1),
      rootHash: z.string().regex(/^[0-9a-f]{64}$/),
      txSignature: z.string().min(1).max(128),
    })
    .strict(),
  /**
   * 链上程序销毁了扣留的 0.5% 转账费（programs/maollar-protocol `harvest_and_burn`）。
   * totalBurned 是链上程序累计销毁量；同一网络、同一累计量只记一次。
   * 别人触发的销毁（程序允许任何人触发）由签名服务补记，txSignature 为 "external"。
   */
  MaoFeesBurned: z
    .object({
      network: z.enum(["devnet", "localnet"]),
      amount: z.string().regex(/^\d+\.\d{8}$/),
      totalBurned: z.string().regex(/^\d+\.\d{8}$/),
      txSignature: z.string().min(1).max(128),
    })
    .strict(),
};

export const anchorMemo = (treeSize: number, rootHash: string) => `maomall:tree-head:v1:${treeSize}:${rootHash}`;

export type Anchor = { network: string; treeSize: number; rootHash: string; txSignature: string; anchoredAt: string };

const toAnchor = (r: Record<string, unknown>): Anchor => ({
  network: String(r.network),
  treeSize: Number(r.tree_size),
  rootHash: String(r.root_hash),
  txSignature: String(r.tx_signature),
  anchoredAt: new Date(String(r.anchored_at)).toISOString(),
});

export async function listAnchors(db: Sql, limit = 20, network?: string): Promise<Anchor[]> {
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT * FROM anchors_view ${network ? "WHERE network = $2" : ""} ORDER BY tree_size DESC LIMIT $1`,
    network ? [limit, network] : [limit],
  );
  return rows.map(toAnchor);
}

export async function recordAnchor(db: Db, kernel: DomainKernel, input: z.infer<(typeof anchorEvents)["TreeHeadAnchored"]>) {
  const actor: Actor = { kind: "system", id: "signer" };
  const r = await kernel.commit(db, {
    ...eventInput(actor, ANCHOR_STREAM, `${input.network}:${input.treeSize}`, 0, "TreeHeadAnchored", input),
    idempotency: { scope: "system:anchor", key: `${input.network}:${input.treeSize}` },
  });
  return { seq: r.event.seq, duplicate: r.duplicate };
}

export const ANCHOR_VIEWS = ["anchors_view"] as const;

export const anchorProjectors: Record<string, Projector> = {
  async TreeHeadAnchored(tx, e) {
    await tx.query(
      `INSERT INTO anchors_view (network, tree_size, root_hash, tx_signature, anchored_at, updated_seq) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (network, tree_size) DO NOTHING`,
      [e.public.network, e.public.treeSize, e.public.rootHash, e.public.txSignature, e.occurredAt, e.seq],
    );
  },
};

export const BURN_STREAM = "mao-burn";

export async function recordBurn(db: Db, kernel: DomainKernel, input: z.infer<(typeof anchorEvents)["MaoFeesBurned"]>) {
  const actor: Actor = { kind: "system", id: "signer" };
  const key = `${input.network}:${input.totalBurned}`;
  const r = await kernel.commit(db, {
    ...eventInput(actor, BURN_STREAM, key, 0, "MaoFeesBurned", input),
    idempotency: { scope: "system:burn", key },
  });
  return { seq: r.event.seq, duplicate: r.duplicate };
}

export type Burn = { network: string; amount: string; totalBurned: string; txSignature: string; at: string };

export async function listBurns(db: Sql, limit = 20, network?: string): Promise<Burn[]> {
  const { rows } = await db.query<{ public: unknown; occurred_at: unknown }>(
    `SELECT public, occurred_at FROM events WHERE type = 'MaoFeesBurned' ${network ? "AND public->>'network' = $2" : ""} ORDER BY seq DESC LIMIT $1`,
    network ? [limit, network] : [limit],
  );
  return rows.map((r) => {
    const p = (typeof r.public === "string" ? JSON.parse(r.public) : r.public) as Record<string, string>;
    return { network: p.network!, amount: p.amount!, totalBurned: p.totalBurned!, txSignature: p.txSignature!, at: new Date(String(r.occurred_at)).toISOString() };
  });
}
