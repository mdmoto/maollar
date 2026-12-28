import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { acct, readBalance, signTreeHead, spendable, verifyLog, type Actor, type Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { domainKernel, exchangeCommands, exchangePaused, getExchange, listBurns, type ExchangeLimits } from "@maollar/domain";
import { base58Decode, base58Encode, formatAmount, verifyEd25519 } from "@maollar/shared";
import { createKeyPairSignerFromBytes, getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GENESIS, memoryChain, rpcChain, TIER_UNITS, type PayoutChain } from "../src/chain.js";
import { decodeProtocol, DISC, encodeAddress, programAddresses, programErrorName, tierThresholdCents } from "../src/program.js";
import { assertNotMainnet, burnFees, issuance, processPayouts, reconcile, type SignerConfig } from "../src/run.js";

let db: PGlite & Db;
const ex = exchangeCommands(domainKernel);
const buyer: Actor = { kind: "buyer", id: "byr_s" };
const ADDR = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const limits: ExchangeLimits = { minimum: "1", perTx: "5000", perUserDay: "8000", platformDay: "100000" };
const cfg: SignerConfig = { limits, confirmWaitMs: 0 };
const units = (n: number) => BigInt(n) * 10n ** 8n;

async function earn(orderId: string, usd: string) {
  const sys: Actor = { kind: "provider", id: "stripe" };
  const pub = { orderId, buyerRef: "byr_s", provider: "stripe", amountUsd: usd, providerFeeUsd: "0", eligibleUsd: usd, payables: [{ supplierId: "s1", amountUsd: "1.00" }] };
  await domainKernel.commit(db, { streamType: "test-order", streamId: orderId, expectedVersion: 0, type: "PaymentCaptured", public: pub, actor: sys });
  await domainKernel.commit(db, { streamType: "test-order", streamId: orderId, expectedVersion: 1, type: "DeliveryConfirmed", public: { orderId }, actor: sys });
}

const requestExchange = (amount: string) => ex.request(db, buyer, "byr_s", { amount, limits });

beforeEach(async () => {
  db = new PGlite({ extensions: { pg_trgm } }) as PGlite & Db;
  for (const s of loadMigrationStatements()) await db.exec(s);
  await earn("o1", "10");
  await ex.bindAddress(db, buyer, "byr_s", { address: ADDR, wallet: "Phantom" });
});

describe("payouts through the on-chain program", () => {
  it("sends with the next sequence number, settles once confirmed and reconciles", async () => {
    const chain = memoryChain();
    const a = await requestExchange("1200");
    const b = await requestExchange("300");
    const r = await processPayouts(db, chain, cfg);
    expect(r.settled).toEqual([a.exchangeId, b.exchangeId]);
    expect(chain.state.nextExchangeSeq).toBe(2n);
    // 0.5% 转账费扣留在收款账户里
    expect(chain.state.received.get(ADDR)).toBe(units(1500) - units(1500) / 200n);
    expect(await processPayouts(db, chain, cfg)).toMatchObject({ sent: [], settled: [] });
    expect((await getExchange(db, a.exchangeId))?.status).toBe("settled");
    expect(formatAmount((await readBalance(db, acct.onchain)).creditsPosted)).toBe("1500.00000000");
    const { rows } = await db.query<{ seq: string }>("SELECT seq::text FROM payout_attempts ORDER BY seq");
    expect(rows.map((x) => x.seq)).toEqual(["0", "1"]);
    expect(await reconcile(db, chain, cfg)).toMatchObject({ ok: true, problems: [] });
    expect((await verifyLog(db)).ok).toBe(true);
  });

  it("keeps one exchange in flight and re-sends with the same sequence only after it expired", async () => {
    const chain = memoryChain();
    const a = await requestExchange("100");
    const b = await requestExchange("50");
    chain.behaviour.drop = true;
    expect(await processPayouts(db, chain, cfg)).toMatchObject({ sent: [a.exchangeId], waiting: [a.exchangeId] });
    // 前一笔还可能上链：后面的申请不发
    expect(await processPayouts(db, chain, cfg)).toMatchObject({ sent: [], waiting: [a.exchangeId] });
    chain.advance(200);
    chain.behaviour.drop = false;
    expect((await processPayouts(db, chain, cfg)).settled).toEqual([a.exchangeId, b.exchangeId]);
    const { rows } = await db.query<{ exchange_id: string; seq: string }>("SELECT exchange_id, seq::text FROM payout_attempts ORDER BY seq, attempt");
    expect(rows).toEqual([
      { exchange_id: a.exchangeId, seq: "0" },
      { exchange_id: a.exchangeId, seq: "0" },
      { exchange_id: b.exchangeId, seq: "1" },
    ]);
    expect(chain.state.totalExchanged).toBe(units(150));
  });

  it("a late landing of an expired attempt cannot pay twice: the program rejects the reused sequence", async () => {
    const chain = memoryChain();
    const a = await requestExchange("100");
    chain.behaviour.drop = true;
    await processPayouts(db, chain, cfg);
    const [first] = (await db.query<{ signature: string }>("SELECT signature FROM payout_attempts")).rows;
    chain.advance(200);
    chain.behaviour.drop = false;
    expect((await processPayouts(db, chain, cfg)).settled).toEqual([a.exchangeId]);
    // 即使第一次的交易事后又被广播，同一序号已经用过
    await chain.send(first!.signature);
    expect(await chain.status(first!.signature)).toMatchObject({ state: "failed" });
    expect(programErrorName((await chain.status(first!.signature) as { error: string }).error)).toBe("ExchangeSequenceMismatch");
    expect(chain.state.totalExchanged).toBe(units(100));
  });

  it("returns the Maocoin when the transaction fails on chain", async () => {
    const chain = memoryChain();
    const before = spendable(await readBalance(db, acct.available("byr_s")));
    const r = await requestExchange("100");
    chain.behaviour.fail = '{"InstructionError":[1,{"Custom":6022}]}';
    await processPayouts(db, chain, cfg);
    expect((await processPayouts(db, chain, cfg)).failed).toEqual([r.exchangeId]);
    expect(spendable(await readBalance(db, acct.available("byr_s")))).toBe(before);
    expect((await getExchange(db, r.exchangeId))?.reason).toContain("6022");
    expect(chain.state.nextExchangeSeq).toBe(0n);
  });

  it("refunds and pauses when the program's own limit stops an exchange", async () => {
    const chain = memoryChain({ maxPerWindow: units(150) });
    const a = await requestExchange("100");
    const b = await requestExchange("100");
    const r1 = await processPayouts(db, chain, cfg);
    expect(r1.settled).toEqual([a.exchangeId]);
    const r2 = await processPayouts(db, chain, cfg);
    expect(r2).toMatchObject({ failed: [b.exchangeId], paused: "on-chain ExchangeOverWindowLimit" });
    expect((await exchangePaused(db)).paused).toBe(true);
  });

  it("follows a pause set in the program", async () => {
    const chain = memoryChain();
    await requestExchange("10");
    chain.state.exchangePaused = true;
    expect((await processPayouts(db, chain, cfg)).paused).toBe("paused on chain");
    expect((await exchangePaused(db)).paused).toBe(true);
  });

  it("checks the per-exchange limit independently of the API", async () => {
    const chain = memoryChain();
    await requestExchange("3000");
    const r = await processPayouts(db, chain, { ...cfg, limits: { ...limits, perTx: "1000" } });
    expect(r.paused).toBe("per-exchange limit");
    expect(r.sent).toEqual([]);
  });

  it("keeps payout attempts append-only", async () => {
    const chain = memoryChain();
    await requestExchange("10");
    await processPayouts(db, chain, cfg);
    await expect(db.query("UPDATE payout_attempts SET amount = 1")).rejects.toThrow(/APPEND_ONLY/);
    await expect(db.query("DELETE FROM payout_attempts")).rejects.toThrow(/APPEND_ONLY/);
  });

  it("refuses to run against mainnet", async () => {
    const chain = { ...memoryChain(), genesisHash: async () => GENESIS.mainnet } as PayoutChain;
    await expect(assertNotMainnet(chain)).rejects.toThrow(/mainnet/);
    const fake = { ...memoryChain({ network: "devnet" }) } as PayoutChain;
    await expect(assertNotMainnet(fake)).rejects.toThrow(/not devnet/);
  });
});

describe("reconciliation", () => {
  it("pauses when the program paid out more than the ledger settled", async () => {
    const chain = memoryChain();
    chain.state.totalExchanged = units(500);
    chain.state.nextExchangeSeq = 1n;
    const rec = await reconcile(db, chain, cfg);
    expect(rec.problems[0]).toContain("program exchanged");
    expect((await exchangePaused(db)).paused).toBe(true);
    const { rows } = await db.query<{ ok: boolean }>("SELECT ok FROM chain_snapshots");
    expect(rows).toEqual([{ ok: false }]);
  });

  it("pauses when the program minted more tiers than the ledger", async () => {
    const chain = memoryChain({ tiersMinted: 3 });
    expect((await reconcile(db, chain, cfg)).problems.join()).toContain("program minted 3 tiers");
  });

  it("publishes the program state in the snapshot", async () => {
    const chain = memoryChain();
    await reconcile(db, chain, cfg);
    const { rows } = await db.query<{ reserve_balance: string; detail: { program: { tiersMinted: number } } }>("SELECT reserve_balance::text, detail FROM chain_snapshots");
    expect(rows[0]!.reserve_balance).toBe(formatAmount(TIER_UNITS));
    expect(rows[0]!.detail.program.tiersMinted).toBe(1);
  });
});

describe("issuance and burning", () => {
  it("reports sales with the signed tree head, confirms after the delay and mints the tier", async () => {
    const chain = memoryChain({ tiersMinted: 0 });
    const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
    const head = await signTreeHead(db, { keyId: "tk", privateKey: keys.privateKey });
    let r = await issuance(db, chain, cfg);
    expect(r.done).toEqual(["report:1000:confirmed"]);
    expect(chain.state.pendingLogSize).toBe(BigInt(head.treeSize));
    expect((await issuance(db, chain, cfg)).done).toEqual([]); // 等待期内什么都不做
    chain.tick(3600n);
    r = await issuance(db, chain, cfg);
    expect(r.done).toEqual(["confirm:confirmed", "mint:1:confirmed"]);
    expect(chain.state.tiersMinted).toBe(1n);
    expect((await issuance(db, chain, cfg)).done).toEqual([]);
  });

  it("does not report without a reporter key", async () => {
    const chain = memoryChain({ tiersMinted: 0, withReporter: false });
    const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
    await signTreeHead(db, { keyId: "tk", privateKey: keys.privateKey });
    expect((await issuance(db, chain, cfg)).done).toEqual([]);
  });

  it("burns withheld fees and records each burn in the public log", async () => {
    const chain = memoryChain();
    expect((await burnFees(db, chain, cfg)).state).toBe("nothing-to-burn");
    await requestExchange("1000");
    await processPayouts(db, chain, cfg);
    const r = await burnFees(db, chain, cfg);
    expect(r).toMatchObject({ state: "burned", amount: "5.00000000" });
    expect(chain.state.supply).toBe(2n * TIER_UNITS - units(5));
    expect((await listBurns(db))[0]).toMatchObject({ amount: "5.00000000", totalBurned: "5.00000000" });
    expect((await burnFees(db, chain, cfg)).state).toBe("waiting");
    // 别人触发的销毁也补记
    chain.state.totalBurned += units(2);
    expect(await burnFees(db, chain, cfg)).toMatchObject({ state: "recorded-external", totalBurned: "7.00000000" });
    expect((await verifyLog(db)).ok).toBe(true);
  });
});

describe("program encoding", () => {
  it("matches the Anchor discriminators and the Rust tier thresholds", async () => {
    for (const [name, d] of Object.entries(DISC)) {
      const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`global:${name}`)));
      expect([...h.slice(0, 8)]).toEqual([...d]);
    }
    expect([1n, 2n, 3n, 4n, 5n, 6n].map(tierThresholdCents)).toEqual([1n, 10_000_000n, 20_000_000n, 30_000_000n, 50_000_000n, 80_000_000n]);
  });

  it("decodes the protocol account layout", () => {
    const data = new Uint8Array(614);
    const v = new DataView(data.buffer);
    data.set(encodeAddress(ADDR as never), 108); // exchanger
    v.setBigUint64(300, 4n, true);
    v.setBigUint64(422, 17n, true);
    data[412] = 1;
    v.setBigUint64(478, 123n, true);
    const s = decodeProtocol(data);
    expect(s).toMatchObject({ exchanger: ADDR, tiersMinted: 4n, nextExchangeSeq: 17n, hasPendingReport: true, totalBurned: 123n });
  });
});

describe("rpcChain", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("builds a signed program exchange with ATA creation and memo", async () => {
    const kp = (await crypto.subtle.generateKey("Ed25519", true, ["sign"])) as CryptoKeyPair;
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
    const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
    const exchanger = await createKeyPairSignerFromBytes(new Uint8Array([...pkcs8.slice(-32), ...pub]));
    const blockhash = base58Encode(crypto.getRandomValues(new Uint8Array(32)));
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const req = JSON.parse(String(init.body)) as { id: number; method: string };
      const result =
        req.method === "getLatestBlockhash" ? { context: { slot: 1 }, value: { blockhash, lastValidBlockHeight: 1234 } } : req.method === "getGenesisHash" ? GENESIS.devnet : null;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), { headers: { "content-type": "application/json" } });
    });
    const mint = base58Encode(crypto.getRandomValues(new Uint8Array(32)));
    const programId = "Dav2M7EdxjbRbUFqf87WKYtLVjeXAdxWoxNpg7RWzYFJ";
    const chain = await rpcChain({ rpcUrl: "http://rpc.test", network: "devnet", programId, mint, exchanger });
    await assertNotMainnet(chain);
    const p = await chain.prepareExchange({ seq: 7n, to: ADDR, amount: units(25), ref: "exc_1" });
    expect(p.lastValidBlockHeight).toBe(1234n);

    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(p.wire));
    const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as unknown as {
      staticAccounts: string[];
      instructions: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[];
    };
    const programs = msg.instructions.map((i) => String(msg.staticAccounts[i.programAddressIndex]));
    expect(programs).toEqual(["ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", programId, "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"]);
    expect(new TextDecoder().decode(msg.instructions[2]!.data)).toBe("maomall:exc_1");
    // exchange：判别 8 字节 + 序号 + 数量 + 申请编号的哈希
    const data = msg.instructions[1]!.data!;
    expect([...data.slice(0, 8)]).toEqual([...DISC.exchange]);
    const dv = new DataView(data.buffer, data.byteOffset);
    expect(dv.getBigUint64(8, true)).toBe(7n);
    expect(dv.getBigUint64(16, true)).toBe(units(25));
    const ref = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("exc_1")));
    expect([...data.slice(24, 56)]).toEqual([...ref]);
    // 账户顺序与程序一致：protocol、兑换签名人、mint、发放金库、收款账户、Token-2022
    const pa = await programAddresses(programId);
    const accounts = msg.instructions[1]!.accountIndices!.map((i) => String(msg.staticAccounts[i]));
    expect(accounts[0]).toBe(pa.protocol);
    expect(accounts[1]).toBe(exchanger.address);
    expect(accounts[2]).toBe(mint);
    expect(accounts[3]).toBe(pa.distributionVault);
    expect(accounts[5]).toBe("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
    const sig = tx.signatures[exchanger.address]!;
    expect(await verifyEd25519(base58Decode(exchanger.address), new Uint8Array(tx.messageBytes), new Uint8Array(sig))).toBe(true);
  });
});
