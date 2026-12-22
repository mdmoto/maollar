import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { beforeEach, describe, expect, it } from "vitest";
import { assess, commit, KernelError, RISK_POLICY, refundStats, type AppendInput, type Db } from "../src/index.js";

let db: PGlite & Db;
beforeEach(async () => {
  const pg = new PGlite({ extensions: { pg_trgm } });
  for (const s of loadMigrationStatements()) await pg.exec(s);
  db = pg as PGlite & Db;
});

const actor = { kind: "provider", id: "stripe" } as const;
const ev = (streamId: string, version: number, type: string, pub: Record<string, unknown>): AppendInput => ({
  streamType: "order",
  streamId,
  expectedVersion: version,
  type,
  public: { orderId: streamId, ...pub } as AppendInput["public"],
  actor,
});
const capture = (id: string, buyerRef: string, supplierId: string) =>
  commit(db, ev(id, 0, "PaymentCaptured", { buyerRef, provider: "stripe", amountUsd: "20.00", providerFeeUsd: "0.60", eligibleUsd: "20.00", payables: [{ supplierId, amountUsd: "15.00" }] }));

describe("risk control", () => {
  it("counts refunds per party and attributes liability, including unconditional promises", async () => {
    await capture("o1", "b1", "s1");
    await capture("o2", "b1", "s1");
    await capture("o3", "b1", "s2");
    await commit(db, ev("o1", 1, "PaymentRefunded", { amountUsd: "20.00", liability: "buyer" }));
    await commit(db, ev("o2", 1, "PaymentRefunded", { amountUsd: "20.00", liability: "buyer", unconditionalPromise: true }));
    await commit(db, ev("o3", 1, "PaymentRefunded", { amountUsd: "5.00", liability: "supplier" }));

    const since = new Date(Date.now() - 30 * 86400_000);
    const buyer = await refundStats(db, "buyer", "b1", since);
    expect(buyer).toMatchObject({ orders: 3, refunds: 3, liableRefunds: 1, liableRefundedUsd: "20.00000000", capturedUsd: "60.00000000" });
    const s1 = await refundStats(db, "supplier", "s1", since);
    expect(s1).toMatchObject({ orders: 2, refunds: 2, liableRefunds: 1 });
    const s2 = await refundStats(db, "supplier", "s2", since);
    expect(s2).toMatchObject({ orders: 1, liableRefunds: 1, liableRefundedUsd: "5.00000000" });
  });

  it("punishes nobody until the owner sets thresholds", async () => {
    const stats = { party: "buyer" as const, ref: "b1", since: "", orders: 10, capturedUsd: "0", refunds: 10, refundedUsd: "0", liableRefunds: 10, liableRefundedUsd: "0" };
    expect(assess(stats).level).toBe("none");
    const policy = { ...RISK_POLICY, minOrders: 5, thresholds: { warning: 1000, restricted: 3000, suspended: 6000 } };
    expect(assess({ ...stats, liableRefunds: 1 }, policy)).toMatchObject({ level: "warning", rateBps: 1000 });
    expect(assess({ ...stats, liableRefunds: 4 }, policy).level).toBe("restricted");
    expect(assess({ ...stats, liableRefunds: 7 }, policy).level).toBe("suspended");
    expect(assess({ ...stats, orders: 4, liableRefunds: 4 }, policy).reasonCode).toBe("INSUFFICIENT_SAMPLE");
  });

  it("records decisions in the public log and rejects personal data in them", async () => {
    const decision = (pub: Record<string, unknown>) =>
      commit(db, { streamType: "risk", streamId: "buyer-b1", expectedVersion: "any", type: "AccountWarned", public: pub as AppendInput["public"], actor: { kind: "system", id: "risk" } });
    const r = await decision({ party: "buyer", ref: "b1", reasonCode: "REFUND_RATE", policyVersion: RISK_POLICY.version, rateBps: 1200 });
    expect(r.event.type).toBe("AccountWarned");
    await expect(decision({ party: "buyer", ref: "b1", reasonCode: "REFUND_RATE", policyVersion: "x", email: "a@b.c" })).rejects.toSatisfy(
      (e) => e instanceof KernelError && e.code === "INVALID_EVENT",
    );
  });
});
