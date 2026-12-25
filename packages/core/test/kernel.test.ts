import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { formatAmount, parseAmount, verifyConsistency, verifyInclusion } from "@maollar/shared";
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
  const pg = new PGlite({ extensions: { pg_trgm } });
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

  it("still refuses a reused key when the caller says it already checked it", async () => {
    const body = { buyerRef: "b1", provider: "stripe", amountUsd: "11.77", providerFeeUsd: "0.40", eligibleUsd: "11.77", payables: [{ supplierId: "s1", amountUsd: "10.00" }] };
    await commit(db, order("o3", 0, "PaymentCaptured", body, "evt_3"));
    // 调用方以为没人用过这个键（并发时可能发生）：内核不再查，但唯一索引仍然拦下，不会记第二次
    const dup = { ...order("o4", 0, "PaymentCaptured", body), idempotency: { scope: "stripe", key: "evt_3", checked: true } };
    await expectCode(commit(db, dup), "CONCURRENCY_CONFLICT");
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

  const refund = (orderId: string, version: number, amountUsd: string, liability: string, extra: Record<string, unknown> = {}) =>
    commit(db, order(orderId, version, "PaymentRefunded", { amountUsd, liability, ...extra }));
  const show = (r: { transfers: { code: string; amount: bigint }[] }) => r.transfers.map((t) => [t.code, formatAmount(t.amount)]);

  it("buyer at fault: buyer loses the 15%, fund and budget keep their share, reward still paid", async () => {
    await commit(db, capture("o1", "11.77"));
    const r = await refund("o1", 1, "11.77", "buyer");
    expect(show(r)).toEqual([
      ["refund.payable", "10.00000000"],
      ["refund.ops", "0.19300000"], // 不退的手续费由经营预算承担
      ["refund.subsidy", "0.20700000"], // 经营预算不足部分由发起方补贴
      ["refund", "10.40000000"], // 11.77 − 基金 1.177 − 经营预算 0.193
      ["refund.release", "11770.00000000"], // 奖励照发
    ]);
    expect((await bal(acct.fund)).posted).toBe("1.17700000");
    expect((await bal(acct.available("b1"))).spendable).toBe("11770.00000000");
    await expectCode(refund("o1", 2, "0.01", "buyer"), "REFUND_EXCEEDS_CAPTURE");
  });

  it("supplier at fault or unconditional promise: buyer refunded in full, 15% taken from the supplier", async () => {
    for (const [id, extra] of [["o1", { liability: "supplier" }], ["o2", { liability: "buyer", unconditionalPromise: true }]] as const) {
      await commit(db, capture(id, "11.77"));
      const r = await commit(db, order(id, 1, "PaymentRefunded", { amountUsd: "11.77", ...extra }));
      expect(show(r).slice(0, 2)).toEqual([
        ["refund.payable", "10.00000000"],
        ["refund.penalty", "1.37000000"],
      ]);
      expect(show(r)).toContainEqual(["refund", "11.77000000"]);
    }
    expect((await bal(acct.payable("s1"))).posted).toBe("-2.74000000"); // 从后续结算中扣回
  });

  it("platform at fault: buyer refunded in full, the operating budget pays", async () => {
    await commit(db, capture("o1", "11.77"));
    const r = await refund("o1", 1, "11.77", "platform");
    expect(show(r)).toEqual([
      ["refund.payable", "10.00000000"],
      ["refund.ops", "0.19300000"],
      ["refund.subsidy", "1.57700000"],
      ["refund", "11.77000000"],
      ["refund.release", "11770.00000000"],
    ]);
  });

  it("partial refunds keep the reward frozen until delivery and never create a GMV deficit", async () => {
    await commit(db, capture("o1", "11.77"));
    const r = await refund("o1", 1, "5.885", "buyer");
    expect(show(r)).toEqual([
      ["refund.payable", "5.00000000"],
      ["refund.ops", "0.19300000"],
      ["refund.subsidy", "0.00700000"],
      ["refund", "5.20000000"],
    ]);
    expect((await bal(acct.available("b1"))).pending).toBe("11770.00000000");
    await commit(db, order("o1", 2, "DeliveryConfirmed", {}));
    expect((await bal(acct.available("b1"))).spendable).toBe("11770.00000000");
    await commit(db, capture("o2", "11.77"));
    const report = await verifyLog(db);
    expect(report.gmv).toEqual({ progress: "23.54000000", deficit: "0.00000000" });
    expect(report.problems).toEqual([]);
  });

  it("requires the liable supplier when an order has several", async () => {
    await commit(db, capture("o1", "30.00", { payables: [{ supplierId: "s1", amountUsd: "10.00" }, { supplierId: "s2", amountUsd: "10.00" }] }));
    await expectCode(refund("o1", 1, "30.00", "supplier"), "INVALID_EVENT");
    const r = await refund("o1", 1, "30.00", "supplier", { supplierId: "s2" });
    expect(r.transfers.find((t) => t.code === "refund.penalty")?.debit).toBe(acct.payable("s2"));
  });

  it("lets a buyer exchange Maocoin for on-chain MAO in two steps", async () => {
    await commit(db, capture("o1", "11.77"));
    await commit(db, order("o1", 1, "DeliveryConfirmed", {}));
    const ex = (type: string, version: number, pub: Record<string, unknown>) =>
      commit(db, { streamType: "exchange", streamId: "x1", expectedVersion: version, type, public: { exchangeId: "x1", ...pub } as AppendInput["public"], actor: system });
    await expectCode(ex("MaocoinExchangeRequested", 0, { buyerRef: "b1", amount: "20000" }), "INSUFFICIENT_BALANCE");
    await ex("MaocoinExchangeRequested", 0, { buyerRef: "b1", amount: "10000" });
    expect((await bal(acct.available("b1"))).spendable).toBe("1770.00000000");
    await ex("MaocoinExchangeFailed", 1, { reason: "rpc timeout" });
    expect((await bal(acct.available("b1"))).spendable).toBe("11770.00000000");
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
      commit(db, { streamType: "settlement", streamId: "batch-1", expectedVersion: 0, type: "SettlementPaid", public: { supplierId: "s1", batchId: "batch-1", currency: "USD", amount: "10.01" }, actor: system }),
      "INSUFFICIENT_BALANCE",
    );
    await commit(db, { streamType: "settlement", streamId: "batch-1", expectedVersion: 0, type: "SettlementPaid", public: { supplierId: "s1", batchId: "batch-1", currency: "USD", amount: "10.00" }, actor: system });
    expect((await bal(acct.payable("s1"))).posted).toBe("0.00000000");
  });

  it("rejects malformed payloads before touching the database", async () => {
    await expectCode(commit(db, capture("o1", "11.7700000001")), "INVALID_EVENT");
    await expectCode(commit(db, capture("o1", "11.77", { buyerEmail: "a@example.com" })), "INVALID_EVENT"); // 未声明字段不得进入公开日志
    await expectCode(commit(db, capture("o1", "5.00")), "INVALID_EVENT"); // 成本 + 手续费超过实付
    expect((await verifyLog(db)).treeSize).toBe(0);
  });
});

describe("audit and transparency", () => {
  async function scenario() {
    await commit(db, capture("o1", "11.77"));
    await commit(db, order("o1", 1, "PaymentRefunded", { amountUsd: "1.00", liability: "buyer" }));
    await commit(db, order("o1", 2, "DeliveryConfirmed", {}));
    await commit(db, capture("o2", "250.00", { payables: [{ supplierId: "s2", amountUsd: "200.00" }] }));
    await commit(db, order("o2", 1, "PaymentRefunded", { amountUsd: "250.00", liability: "supplier" }));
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

describe("CNY payables and FX (owner decision 2026-12-03)", () => {
  // 72.50 元按价格版本汇率 0.13812345 折 10.01395013 美元；售价 12.20
  const cnyCapture = (orderId: string) =>
    capture(orderId, "12.20", { payables: [{ supplierId: "s1", currency: "CNY", amount: "72.50", amountUsd: "10.01395013" }] });
  const settle = (batchId: string, amount: string, usdSpent: string) =>
    commit(db, { streamType: "settlement", streamId: batchId, expectedVersion: 0, type: "SettlementPaid", public: { supplierId: "s1", batchId, currency: "CNY", amount, usdSpent, provider: "airwallex" }, actor: system });

  it("books the supplier payable in CNY at its original price and parks the USD in an FX position", async () => {
    const r = await commit(db, cnyCapture("o1"));
    expect(r.transfers.filter((t) => t.code.startsWith("capture.payable")).map((t) => [t.code, t.debit, t.credit, formatAmount(t.amount)])).toEqual([
      ["capture.payable.fx", "USD:clearing:stripe", acct.fxUsd, "10.01395013"],
      ["capture.payable.cny", acct.fxCny, acct.payable("s1", "CNY"), "72.50000000"],
    ]);
    expect((await bal(acct.payable("s1", "CNY"))).posted).toBe("72.50000000");
    expect((await bal("USD:clearing:stripe")).posted).toBe("0.00000000");
  });

  it("charges an adverse rate move to the operating budget at settlement and closes the position", async () => {
    await commit(db, cnyCapture("o1"));
    const ops = (await bal(acct.ops)).posted;
    // 结算时人民币升值：72.50 元实际花了 10.10 美元
    const r = await settle("b1", "72.50", "10.10");
    expect(r.transfers.map((t) => [t.code, formatAmount(t.amount)])).toEqual([
      ["settlement", "72.50000000"],
      ["settlement.fx.buy", "72.50000000"],
      ["settlement.fx.sell", "10.10000000"],
      ["settlement.fx.loss", "0.08604987"],
    ]);
    expect((await bal(acct.fxUsd)).posted).toBe("0.00000000");
    expect((await bal(acct.fxCny)).posted).toBe("0.00000000");
    expect((await bal(acct.payable("s1", "CNY"))).posted).toBe("0.00000000");
    expect(formatAmount(parseAmount((await bal(acct.ops)).posted) - parseAmount(ops))).toBe("-0.08604987");
    expect((await verifyLog(db)).problems).toEqual([]);
  });

  it("credits a favourable move to the operating budget, using the average cost across orders", async () => {
    await commit(db, cnyCapture("o1"));
    await commit(db, cnyCapture("o2"));
    const r = await settle("b1", "145.00", "19.90");
    expect(r.transfers.find((t) => t.code === "settlement.fx.gain")?.amount).toBe(parseAmount("0.12790026"));
    expect((await bal(acct.fxUsd)).posted).toBe("0.00000000");
  });

  it("takes a supplier-fault penalty from the CNY payable at the booked rate", async () => {
    await commit(db, cnyCapture("o1"));
    const r = await commit(db, order("o1", 1, "PaymentRefunded", { amountUsd: "12.20", liability: "supplier" }));
    const codes = Object.fromEntries(r.transfers.filter((t) => t.code.startsWith("refund.p")).map((t) => [t.code, formatAmount(t.amount)]));
    expect(codes).toMatchObject({
      "refund.payable.cny": "72.50000000",
      "refund.payable.fx": "10.01395013",
      "refund.penalty.fx": "1.78604987", // 基金 1.22 + 经营预算 0.56604987
      "refund.penalty.cny": "12.93082289", // 按 72.50 / 10.01395013 折算
    });
    // 商家欠 12.93 元，从下次结算中扣；对应的美元已从敞口释放给买家
    expect((await bal(acct.payable("s1", "CNY"))).posted).toBe("-12.93082289");
    expect((await bal(acct.fxUsd)).posted).toBe("-1.78604987");
    expect((await bal(acct.fxCny)).posted).toBe("12.93082289");
    expect((await verifyLog(db)).problems).toEqual([]);
  });

  it("refuses to settle more CNY than is owed", async () => {
    await commit(db, cnyCapture("o1"));
    await expectCode(settle("b1", "80.00", "11.00"), "INSUFFICIENT_BALANCE");
  });
});

