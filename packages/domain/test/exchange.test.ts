import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { acct, readBalance, spendable, verifyLog, type Actor, type Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { formatAmount } from "@maollar/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { domainKernel, exchangeCommands, maocoinBalance, myExchanges, payoutState, publicExchanges, type DomainError, type ExchangeLimits } from "../src/index.js";

let db: PGlite & Db;
const ex = exchangeCommands(domainKernel);
const buyer: Actor = { kind: "buyer", id: "byr_a" };
const admin: Actor = { kind: "admin", id: "adam" };
const A1 = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const A2 = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const limits: ExchangeLimits = { minimum: "1", perTx: "5000", perUserDay: "8000", platformDay: "100000" };

async function rejects(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toSatisfy((e) => (e as DomainError).code === code);
}

/** 让买家通过一笔已收货的订单获得 Maocoin 奖励（第 1 档每美元 1000 Maocoin） */
async function earn(buyerRef: string, orderId: string, usd: string) {
  const sys: Actor = { kind: "provider", id: "stripe" };
  await domainKernel.commit(db, {
    streamType: "test-order",
    streamId: orderId,
    expectedVersion: 0,
    type: "PaymentCaptured",
    public: { orderId, buyerRef, provider: "stripe", amountUsd: usd, providerFeeUsd: "0", eligibleUsd: usd, payables: [{ supplierId: "s1", amountUsd: "1.00" }] },
    actor: sys,
  });
  await domainKernel.commit(db, { streamType: "test-order", streamId: orderId, expectedVersion: 1, type: "DeliveryConfirmed", public: { orderId }, actor: sys });
}

beforeEach(async () => {
  db = new PGlite({ extensions: { pg_trgm } }) as PGlite & Db;
  for (const s of loadMigrationStatements()) await db.exec(s);
});

describe("exchange", () => {
  it("binds once, locks the address and changes only after the waiting period", async () => {
    await ex.bindAddress(db, buyer, "byr_a", { address: A1, wallet: "Phantom" });
    await rejects(ex.bindAddress(db, buyer, "byr_a", { address: A2, wallet: "Phantom" }), "ALREADY_EXISTS");
    const effectiveAt = new Date(Date.now() + 7 * 86400_000).toISOString();
    await ex.requestAddressChange(db, buyer, "byr_a", { address: A2, wallet: "Solflare", effectiveAt });
    const s = await payoutState(db, "byr_a");
    expect(s?.address).toBe(A1);
    expect(s?.pending?.address).toBe(A2);
    // 到期后自动生效
    expect((await payoutState(db, "byr_a", new Date(Date.now() + 8 * 86400_000)))?.address).toBe(A2);
    // 冻结撤销更换
    expect(await ex.cancelAddressChange(db, buyer, "byr_a", "freeze")).toEqual({ cancelled: true });
    expect((await payoutState(db, "byr_a", new Date(Date.now() + 8 * 86400_000)))?.address).toBe(A1);
  });

  it("reserves Maocoin, enforces limits and settles or refunds", async () => {
    await earn("byr_a", "o1", "10");
    const bal = await maocoinBalance(db, "byr_a");
    expect(Number(bal.available)).toBeGreaterThan(9000);
    await rejects(ex.request(db, buyer, "byr_a", { amount: "10", limits }), "INVALID_STATE"); // 未绑定
    await ex.bindAddress(db, buyer, "byr_a", { address: A1, wallet: "Phantom" });
    await rejects(ex.request(db, buyer, "byr_a", { amount: "0.5", limits }), "EXCHANGE_LIMIT");
    await rejects(ex.request(db, buyer, "byr_a", { amount: "6000", limits }), "EXCHANGE_LIMIT");

    const r1 = await ex.request(db, buyer, "byr_a", { amount: "5000", limits });
    expect(r1.address).toBe(A1);
    await rejects(ex.request(db, buyer, "byr_a", { amount: "3500", limits }), "EXCHANGE_LIMIT"); // 24 小时上限
    expect((await maocoinBalance(db, "byr_a")).exchanging).toBe("5000.00000000");

    await ex.settle(db, r1.exchangeId, "sig1");
    expect(await ex.settle(db, r1.exchangeId, "sig1")).toEqual({ duplicate: true });
    const onchain = await readBalance(db, acct.onchain);
    expect(formatAmount(onchain.creditsPosted)).toBe("5000.00000000");

    const r2 = await ex.request(db, buyer, "byr_a", { amount: "2000", limits });
    await ex.fail(db, r2.exchangeId, "expired");
    expect(formatAmount(spendable(await readBalance(db, acct.available("byr_a"))))).toBe(bal.available.replace(/^(\d+)/, (n) => String(Number(n) - 5000)));

    const mine = await myExchanges(db, "byr_a");
    expect(mine.map((x) => x.status).sort()).toEqual(["failed", "settled"]);
    const pub = await publicExchanges(db);
    expect(pub[0]!.address).toMatch(/^\w{4}…\w{4}$/);
    expect(JSON.stringify(pub)).not.toContain("byr_a");
    expect((await verifyLog(db)).ok).toBe(true);
  });

  it("blocks exchange while paused or while an address change is pending", async () => {
    await earn("byr_a", "o1", "10");
    await ex.bindAddress(db, buyer, "byr_a", { address: A1, wallet: "Phantom" });
    await ex.pause(db, { kind: "system", id: "signer" }, "reconciliation mismatch");
    await rejects(ex.request(db, buyer, "byr_a", { amount: "10", limits }), "EXCHANGE_PAUSED");
    await rejects(ex.resume(db, buyer), "FORBIDDEN");
    await ex.resume(db, admin, "checked");
    await ex.requestAddressChange(db, buyer, "byr_a", { address: A2, wallet: "Phantom", effectiveAt: new Date(Date.now() + 86400_000).toISOString() });
    await rejects(ex.request(db, buyer, "byr_a", { amount: "10", limits }), "EXCHANGE_ON_HOLD");
  });

  it("rebuilds the exchange views from the log", async () => {
    await earn("byr_a", "o1", "10");
    await ex.bindAddress(db, buyer, "byr_a", { address: A1, wallet: "Phantom" });
    const r = await ex.request(db, buyer, "byr_a", { amount: "100", limits });
    await ex.settle(db, r.exchangeId, "sig");
    await ex.pause(db, admin, "maintenance");
    const before = await db.query("SELECT * FROM exchanges_view ORDER BY exchange_id");
    const p1 = await db.query("SELECT * FROM payout_addresses_view");
    await domainKernel.rebuildViews(db);
    expect((await db.query("SELECT * FROM exchanges_view ORDER BY exchange_id")).rows).toEqual(before.rows);
    expect((await db.query("SELECT * FROM payout_addresses_view")).rows).toEqual(p1.rows);
    expect((await db.query("SELECT paused FROM exchange_control_view")).rows).toEqual([{ paused: true }]);
  });
});
