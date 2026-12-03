import { PGlite } from "@electric-sql/pglite";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { formatAmount, verifyConsistency, verifyInclusion } from "@maollar/shared";
import { beforeEach, describe, expect, it } from "vitest";
import {
  acct,
  commit,
  KernelError,
  posted,
  proveConsistency,
  proveInclusion,
  readBalance,
  signTreeHead,
  spendable,
  verifyLog,
  verifyTreeHead,
  type AppendInput,
  type Db,
} from "../src/index.js";

let db: PGlite & Db;

beforeEach(async () => {
  const pg = new PGlite();
  for (const s of loadMigrationStatements()) await pg.exec(s);
  db = pg as PGlite & Db;
});

const system = { kind: "system", id: "test" } as const;
const provider = { kind: "provider", id: "stripe" } as const;

const order = (orderId: string, version: number, type: string, pub: Record<string, unknown>, key?: string): AppendInput => ({
  streamType: "order",
  streamId: orderId,
  expectedVersion: version,
  type,
  public: { orderId, ...pub } as AppendInput["public"],
  actor: provider,
  ...(key ? { idempotency: { scope: "stripe", key } } : {}),
});

const capture = (orderId: string, amountUsd: string, extra: Record<string, unknown> = {}) =>
  order(orderId, 0, "PaymentCaptured", {
    buyerRef: "b1",
    provider: "stripe",
    amountUsd,
    providerFeeUsd: "0.40",
    eligibleUsd: amountUsd,
    payables: [{ supplierId: "s1", amountUsd: "10.00" }],
    ...extra,
  });

const bal = async (code: string) => {
  const b = await readBalance(db, code);
  return { posted: formatAmount(posted(b)), spendable: formatAmount(spendable(b)), pending: formatAmount(b.creditsPending) };
};

async function expectCode(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toSatisfy((e) => e instanceof KernelError && e.code === code);
}

describe("event store", () => {
  it("assigns gapless sequence numbers and enforces stream versions", async () => {
    const a = await commit(db, { streamType: "supplier", streamId: "s1", expectedVersion: 0, type: "SupplierInvited", public: { by: "partner-1" }, actor: system });
    const b = await commit(db, { streamType: "supplier", streamId: "s1", expectedVersion: 1, type: "SupplierJoined", public: {}, actor: system });
    expect([a.event.seq, b.event.seq]).toEqual([0, 1]);
    expect(b.event.streamVersion).toBe(2);
    await expectCode(
      commit(db, { streamType: "supplier", streamId: "s1", expectedVersion: 1, type: "SupplierSubmitted", public: {}, actor: system }),
      "CONCURRENCY_CONFLICT",
    );
    // 失败的写入不占用序号
    const c = await commit(db, { streamType: "supplier", streamId: "s2", expectedVersion: 0, type: "SupplierInvited", public: {}, actor: system });
    expect(c.event.seq).toBe(2);
  });

  it("returns the original result for a repeated idempotency key and rejects a changed body", async () => {
    const first = await commit(db, capture("o1", "11.77"));
    const again = await commit(db, { ...capture("o1", "11.77"), idempotency: { scope: "stripe", key: "evt_1" } }).catch(() => null);
    expect(again).toBeNull(); // 没有幂等键时，第二次 Capture 被拒绝

    const k1 = await commit(db, order("o2", 0, "PaymentCaptured", { buyerRef: "b1", provider: "stripe", amountUsd: "11.77", providerFeeUsd: "0.40", eligibleUsd: "11.77", payables: [{ supplierId: "s1", amountUsd: "10.00" }] }, "evt_2"));
    const k2 = await commit(db, order("o2", 0, "PaymentCaptured", { buyerRef: "b1", provider: "stripe", amountUsd: "11.77", providerFeeUsd: "0.40", eligibleUsd: "11.77", payables: [{ supplierId: "s1", amountUsd: "10.00" }] }, "evt_2"));
    expect(k2.duplicate).toBe(true);
    expect(k2.event.seq).toBe(k1.event.seq);
    expect(k2.transfers).toEqual(k1.transfers);
    await expectCode(commit(db, order("o2", 0, "PaymentCaptured", { buyerRef: "b1", provider: "stripe", amountUsd: "99.00", providerFeeUsd: "0.40", eligibleUsd: "11.77", payables: [{ supplierId: "s1", amountUsd: "10.00" }] }, "evt_2")), "IDEMPOTENCY_MISMATCH");
    expect(first.event.seq).toBe(0);
  });

  it("forbids rewriting history at the database level", async () => {
    await commit(db, capture("o1", "11.77"));
    await expect(db.query("UPDATE events SET type = 'X'")).rejects.toThrow(/APPEND_ONLY/);
    await expect(db.query("DELETE FROM ledger_transfers")).rejects.toThrow(/APPEND_ONLY/);
    await expect(db.query("TRUNCATE events CASCADE")).rejects.toThrow(/APPEND_ONLY/);
    await expect(
      db.query("INSERT INTO ledger_transfers (id, seq, kind, debit, credit, asset, amount, code) VALUES ('x', 0, 'single', 'USD:ops:budget', 'USD:platform:profit', 'USD', 1, 'skim')"),
    ).rejects.toThrow(/LOCKED|PLATFORM_PROFIT/);
  });

  it("keeps only a commitment for personal data, which can be erased without breaking the log", async () => {
    const r = await commit(db, {
      streamType: "buyer",
      streamId: "b1",
      expectedVersion: 0,
      type: "BuyerRegistered",
      public: { country: "US" },
      private: { email: "a@example.com" },
      actor: system,
    });
    expect(r.event.privateCommitment).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(r.event)).not.toContain("example.com");
    await db.query("DELETE FROM event_private WHERE seq = $1", [r.event.seq]);
    expect((await verifyLog(db)).ok).toBe(true);
  });
});

describe("posting rules", () => {
  it("splits a capture with zero platform profit and freezes the Maocoin reward", async () => {
    const r = await commit(db, capture("o1", "11.77"));
    expect(r.transfers.map((t) => [t.code, t.debit, t.credit, formatAmount(t.amount), t.kind])).toEqual([
      ["capture", acct.buyers, "USD:clearing:stripe", "11.77000000", "single"],
      ["capture.payable", "USD:clearing:stripe", acct.payable("s1"), "10.00000000", "single"],
      ["capture.fund", "USD:clearing:stripe", acct.fund, "1.17700000", "single"],
      ["capture.fee", "USD:clearing:stripe", acct.providerFees, "0.40000000", "single"],
      ["capture.ops", "USD:clearing:stripe", acct.ops, "0.19300000", "single"],
      ["mao.issue", acct.mint, acct.pool(1), "100000000.00000000", "single"],
      ["capture.reward", acct.pool(1), acct.available("b1"), "11770.00000000", "pending"],
    ]);
    expect((await bal("USD:clearing:stripe")).posted).toBe("0.00000000");
    expect((await bal(acct.available("b1"))).spendable).toBe("0.00000000");
    expect((await bal(acct.available("b1"))).pending).toBe("11770.00000000");
    await expectCode(commit(db, { ...capture("o1", "11.77"), streamId: "o1", expectedVersion: 1 }), "ALREADY_CAPTURED");
  });

  it("releases the reward on delivery, exactly once", async () => {
    await commit(db, capture("o1", "11.77"));
    await commit(db, order("o1", 1, "DeliveryConfirmed", {}));
    expect((await bal(acct.available("b1"))).spendable).toBe("11770.00000000");
    await expectCode(commit(db, order("o1", 2, "DeliveryConfirmed", {})), "ALREADY_DELIVERED");
  });

  it("handles a partial refund before delivery: proportional reversal, re-frozen reward, GMV deficit", async () => {
    await commit(db, capture("o1", "11.77"));
    const r = await commit(db, order("o1", 1, "PaymentRefunded", { amountUsd: "5.885" }));
    expect(r.transfers.map((t) => [t.code, formatAmount(t.amount)])).toEqual([
      ["refund.payable", "5.00000000"],
      ["refund.fund", "0.58850000"],
      ["refund.ops", "0.19300000"],
      ["refund.subsidy", "0.10350000"], // 手续费不退回，经营预算不足部分由发起方补贴
      ["refund", "5.88500000"],
      ["refund.void", "11770.00000000"],
      ["refund.rereserve", "5885.00000000"],
    ]);
    expect((await bal(acct.available("b1"))).pending).toBe("5885.00000000");
    await expectCode(commit(db, order("o1", 2, "PaymentRefunded", { amountUsd: "6.00" })), "REFUND_EXCEEDS_CAPTURE");

    // 下一笔 Capture 先填缺口，进度不前进
    await commit(db, capture("o2", "11.77"));
    const report = await verifyLog(db);
    expect(report.gmv).toEqual({ progress: "17.65500000", deficit: "0.00000000" });
    expect(report.ok).toBe(true);
  });

  it("claws back after delivery and records a debt that later rewards repay", async () => {
    await commit(db, capture("o1", "11.77"));
    await commit(db, order("o1", 1, "DeliveryConfirmed", {}));
    // 买家把 10000 Maocoin 申请兑换为链上 MAO（预留中）
    const ex = (type: string, version: number, pub: Record<string, unknown>) =>
      commit(db, { streamType: "exchange", streamId: "x1", expectedVersion: version, type, public: { exchangeId: "x1", ...pub } as AppendInput["public"], actor: system });
    await ex("MaocoinExchangeRequested", 0, { buyerRef: "b1", amount: "10000" });
    expect((await bal(acct.available("b1"))).spendable).toBe("1770.00000000");

    const r = await commit(db, order("o1", 2, "PaymentRefunded", { amountUsd: "11.77" }));
    expect(r.transfers.filter((t) => t.asset === "MAOCOIN").map((t) => [t.code, formatAmount(t.amount)])).toEqual([
      ["refund.clawback", "1770.00000000"],
      ["refund.debt", "10000.00000000"],
    ]);
    expect((await bal(acct.debt("b1"))).posted).toBe("-10000.00000000");
    await ex("MaocoinExchangeSettled", 1, { txSignature: "devnet-sig" });

    await commit(db, capture("o2", "11.77"));
    await commit(db, order("o2", 1, "DeliveryConfirmed", {}));
    expect((await bal(acct.debt("b1"))).posted).toBe("0.00000000");
    expect((await bal(acct.available("b1"))).spendable).toBe("1770.00000000");
    expect((await verifyLog(db)).problems).toEqual([]);
  });

  it("splits a capture that crosses a tier boundary and issues the next tier once", async () => {
    await commit(db, capture("o1", "99990.00", { payables: [{ supplierId: "s1", amountUsd: "80000.00" }] }));
    const r = await commit(db, capture("o2", "20.00", { payables: [{ supplierId: "s1", amountUsd: "10.00" }] }));
    const show = r.transfers.map((t) => [t.code, formatAmount(t.amount)]);
    expect(show).toContainEqual(["capture.fund", "1.00000000"]); // 10 USD @ 10%
    expect(show).toContainEqual(["capture.fund", "0.98000000"]); // 10 USD @ 9.8%
    expect(show).toContainEqual(["mao.issue", "100000000.00000000"]);
    expect(r.transfers.filter((t) => t.code === "capture.reward").map((t) => [t.debit, formatAmount(t.amount)])).toEqual([
      [acct.pool(1), "10000.00000000"],
      [acct.pool(2), "10000.00000000"],
    ]);
    await expect(
      db.query("INSERT INTO ledger_transfers (id, seq, kind, debit, credit, asset, amount, code, ref) VALUES ('dup', 0, 'single', 'MAOCOIN:external:mint', 'MAOCOIN:issuance:tier:2', 'MAOCOIN', 1, 'mao.issue', 'tier:2')"),
    ).rejects.toThrow(/issue_once|duplicate/);
  });

  it("settles suppliers only up to what is payable", async () => {
    await commit(db, capture("o1", "11.77"));
    await expectCode(
      commit(db, { streamType: "settlement", streamId: "batch-1", expectedVersion: 0, type: "SettlementPaid", public: { supplierId: "s1", batchId: "batch-1", amountUsd: "10.01" }, actor: system }),
      "INSUFFICIENT_BALANCE",
    );
    await commit(db, { streamType: "settlement", streamId: "batch-1", expectedVersion: 0, type: "SettlementPaid", public: { supplierId: "s1", batchId: "batch-1", amountUsd: "10.00" }, actor: system });
    expect((await bal(acct.payable("s1"))).posted).toBe("0.00000000");
  });

  it("rejects malformed payloads before touching the database", async () => {
    await expectCode(commit(db, capture("o1", "11.7700000001")), "INVALID_EVENT");
    await expectCode(commit(db, capture("o1", "5.00")), "INVALID_EVENT"); // 成本 + 手续费超过实付
    expect((await verifyLog(db)).treeSize).toBe(0);
  });
});

describe("audit and transparency", () => {
  async function scenario() {
    await commit(db, capture("o1", "11.77"));
    await commit(db, order("o1", 1, "PaymentRefunded", { amountUsd: "1.00" }));
    await commit(db, order("o1", 2, "DeliveryConfirmed", {}));
    await commit(db, capture("o2", "250.00", { payables: [{ supplierId: "s2", amountUsd: "200.00" }] }));
    await commit(db, order("o2", 1, "PaymentRefunded", { amountUsd: "250.00" }));
  }

  it("re-derives every transfer and balance from the public events", async () => {
    await scenario();
    const report = await verifyLog(db);
    expect(report.problems).toEqual([]);
    expect(report.treeSize).toBe(5);
    expect(report.totals.USD!.debits).toBe(report.totals.USD!.credits);
  });

  it("detects an event that was altered behind the application's back", async () => {
    await scenario();
    await db.query("ALTER TABLE events DISABLE TRIGGER events_append_only");
    await db.query("UPDATE events SET public = jsonb_set(public, '{amountUsd}', '\"9.99\"') WHERE seq = 1");
    const report = await verifyLog(db);
    expect(report.ok).toBe(false);
    expect(report.problems.join("\n")).toMatch(/leaf hash mismatch at seq 1/);
  });

  it("serves verifiable inclusion and consistency proofs and signed tree heads", async () => {
    await scenario();
    const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
    const head = await signTreeHead(db, { keyId: "test-1", privateKey: keys.privateKey });
    expect(head.treeSize).toBe(5);
    expect(await verifyTreeHead(keys.publicKey, head)).toBe(true);
    expect(await verifyTreeHead(keys.publicKey, { ...head, rootHash: "0".repeat(64) })).toBe(false);

    const inc = await proveInclusion(db, 3, 5);
    expect(inc.rootHash).toBe(head.rootHash);
    expect(await verifyInclusion(inc.leafHash, 3, 5, inc.proof, head.rootHash)).toBe(true);

    const con = await proveConsistency(db, 2, 5);
    expect(await verifyConsistency(2, 5, con.oldRoot, con.newRoot, con.proof)).toBe(true);
  });
});
