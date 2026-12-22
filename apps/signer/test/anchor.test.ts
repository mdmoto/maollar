import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { latestTreeHead, rootAt, verifyTreeHead, type Actor, type Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { domainKernel, listAnchors } from "@maollar/domain";
import { beforeEach, describe, expect, it } from "vitest";
import { anchorTreeHead, type AnchorConfig } from "../src/anchor.js";
import { memoryChain } from "../src/chain.js";

let db: PGlite & Db;
let cfg: AnchorConfig;
let publicKey: CryptoKey;

async function event(n: number) {
  const actor: Actor = { kind: "system", id: "t" };
  await domainKernel.commit(db, { streamType: "note", streamId: `n${n}`, expectedVersion: 0, type: "TestNote", public: { n }, actor });
}

beforeEach(async () => {
  db = new PGlite({ extensions: { pg_trgm } }) as PGlite & Db;
  for (const s of loadMigrationStatements()) await db.exec(s);
  const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  publicKey = keys.publicKey;
  cfg = { treeKey: { keyId: "tk1", privateKey: keys.privateKey }, signEveryMs: 0, anchorEveryMs: 3600_000 };
});

describe("tree head anchoring", () => {
  it("signs the tree head, writes its root to a memo and records the anchor once confirmed", async () => {
    const chain = memoryChain({ hot: 0n, reserve: 0n });
    expect((await anchorTreeHead(db, chain, cfg)).state).toBe("empty");
    for (let i = 0; i < 5; i++) await event(i);
    const sent = await anchorTreeHead(db, chain, cfg);
    expect(sent).toMatchObject({ state: "sent", treeSize: 5 });
    const head = (await latestTreeHead(db))!;
    expect(await verifyTreeHead(publicKey, head)).toBe(true);
    expect(chain.memos).toEqual([`maomall:tree-head:v1:5:${await rootAt(db, 5)}`]);

    expect(await anchorTreeHead(db, chain, cfg)).toMatchObject({ state: "anchored", treeSize: 5 });
    const [a] = await listAnchors(db);
    expect(a).toMatchObject({ network: "localnet", treeSize: 5, rootHash: head.rootHash, txSignature: sent.txSignature });
    // 锚定本身是一条事件，日志变长了，但间隔未到不会再发
    expect(await anchorTreeHead(db, chain, cfg)).toMatchObject({ state: "waiting" });
    expect(chain.memos).toHaveLength(1);
    // 间隔到了，锚定新的树头
    expect(await anchorTreeHead(db, chain, { ...cfg, anchorEveryMs: 0 }, new Date(Date.now() + 1000))).toMatchObject({ state: "sent", treeSize: 6 });
  });

  it("re-sends only after the memo transaction expired without landing", async () => {
    const chain = memoryChain({ hot: 0n, reserve: 0n });
    await event(1);
    chain.behaviour.drop = true;
    await anchorTreeHead(db, chain, cfg);
    expect((await anchorTreeHead(db, chain, cfg)).state).toBe("pending");
    chain.advance(200);
    chain.behaviour.drop = false;
    expect((await anchorTreeHead(db, chain, cfg)).state).toBe("sent");
    expect((await anchorTreeHead(db, chain, cfg)).state).toBe("anchored");
    const { rows } = await db.query("SELECT attempt FROM anchor_attempts");
    expect(rows).toHaveLength(2);
    await expect(db.query("DELETE FROM anchor_attempts")).rejects.toThrow(/APPEND_ONLY/);
  });
});
