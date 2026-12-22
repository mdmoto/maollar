import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { acct, readBalance, spendable, verifyLog, type Actor, type Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { domainKernel, exchangeCommands, exchangePaused, getExchange, type ExchangeLimits } from "@maollar/domain";
import { base58Decode, base58Encode, formatAmount, verifyEd25519 } from "@maollar/shared";
import { getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, createKeyPairSignerFromBytes } from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GENESIS, memoryChain, rpcChain, type PayoutChain } from "../src/chain.js";
import { assertNotMainnet, processPayouts, reconcile, type SignerConfig } from "../src/run.js";

let db: PGlite & Db;
const ex = exchangeCommands(domainKernel);
const buyer: Actor = { kind: "buyer", id: "byr_s" };
const ADDR = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const limits: ExchangeLimits = { minimum: "1", perTx: "5000", perUserDay: "8000", platformDay: "100000" };
const cfg: SignerConfig = { limits, genesisAllowance: 0n };
const units = (n: number) => BigInt(n) * 10n ** 8n;

async function earn(orderId: string, usd: string) {
  const sys: Actor = { kind: "provider", id: "stripe" };
  const pub = { orderId, buyerRef: "byr_s", provider: "stripe", amountUsd: usd, providerFeeUsd: "0", eligibleUsd: usd, payables: [{ supplierId: "s1", amountUsd: "1.00" }] };
  await domainKernel.commit(db, { streamType: "test-order", streamId: orderId, expectedVersion: 0, type: "PaymentCaptured", public: pub, actor: sys });
  await domainKernel.commit(db, { streamType: "test-order", streamId: orderId, expectedVersion: 1, type: "DeliveryConfirmed", public: { orderId }, actor: sys });
}

async function requestExchange(amount: string) {
  return ex.request(db, buyer, "byr_s", { amount, limits });
}

beforeEach(async () => {
  db = new PGlite({ extensions: { pg_trgm } }) as PGlite & Db;
  for (const s of loadMigrationStatements()) await db.exec(s);
  await earn("o1", "10");
  await ex.bindAddress(db, buyer, "byr_s", { address: ADDR, wallet: "Phantom" });
});

describe("signer", () => {
  it("sends once, settles after confirmation and reconciles", async () => {
    const chain = memoryChain({ hot: units(10_000), reserve: units(100_000_000 - 10_000) });
    const r = await requestExchange("1200");
    expect((await processPayouts(db, chain, cfg)).sent).toEqual([r.exchangeId]);
    expect((await processPayouts(db, chain, cfg)).settled).toEqual([r.exchangeId]);
    expect(await processPayouts(db, chain, cfg)).toMatchObject({ sent: [], settled: [] });
    expect(chain.state.received.get(ADDR)).toBe(units(1200));
    const x = await getExchange(db, r.exchangeId);
    expect(x?.status).toBe("settled");
    expect(formatAmount((await readBalance(db, acct.onchain)).creditsPosted)).toBe("1200.00000000");
    const rec = await reconcile(db, chain, cfg);
    expect(rec).toMatchObject({ ok: true, problems: [] });
    expect((await verifyLog(db)).ok).toBe(true);
  });

  it("re-sends only after the first transaction expired without landing", async () => {
    const chain = memoryChain({ hot: units(10_000), reserve: 0n });
    const r = await requestExchange("100");
    chain.behaviour.drop = true;
    await processPayouts(db, chain, cfg);
    expect((await processPayouts(db, chain, cfg)).waiting).toEqual([r.exchangeId]);
    chain.advance(200);
    chain.behaviour.drop = false;
    expect((await processPayouts(db, chain, cfg)).sent).toEqual([r.exchangeId]);
    expect((await processPayouts(db, chain, cfg)).settled).toEqual([r.exchangeId]);
    expect(chain.state.received.get(ADDR)).toBe(units(100));
    const { rows } = await db.query("SELECT attempt FROM payout_attempts WHERE exchange_id = $1", [r.exchangeId]);
    expect(rows).toHaveLength(2);
  });

  it("returns the Maocoin when the transaction fails on chain", async () => {
    const chain = memoryChain({ hot: units(10_000), reserve: 0n });
    const before = spendable(await readBalance(db, acct.available("byr_s")));
    const r = await requestExchange("100");
    chain.behaviour.fail = "custom program error";
    await processPayouts(db, chain, cfg);
    expect((await processPayouts(db, chain, cfg)).failed).toEqual([r.exchangeId]);
    expect(spendable(await readBalance(db, acct.available("byr_s")))).toBe(before);
    expect((await getExchange(db, r.exchangeId))?.reason).toContain("custom program error");
  });

  it("pauses everything when an unknown transfer leaves the hot wallet", async () => {
    const chain = memoryChain({ hot: units(10_000), reserve: 0n });
    chain.refill(0n);
    chain.steal(units(500));
    const rec = await reconcile(db, chain, cfg);
    expect(rec.ok).toBe(false);
    expect(rec.problems[0]).toContain("unrecognised transfer");
    expect((await exchangePaused(db)).paused).toBe(true);
    await requestExchange("10").catch((e) => expect(e.code).toBe("EXCHANGE_PAUSED"));
    const { rows } = await db.query<{ ok: boolean }>("SELECT ok FROM chain_snapshots");
    expect(rows).toEqual([{ ok: false }]);
  });

  it("pauses when on-chain supply exceeds what the ledger issued", async () => {
    const chain = memoryChain({ hot: units(1), reserve: units(100_000_000) });
    expect((await reconcile(db, chain, cfg)).problems[0]).toContain("exceeds issued tiers");
  });

  it("checks the per-exchange limit independently of the API", async () => {
    const chain = memoryChain({ hot: units(10_000), reserve: 0n });
    await requestExchange("3000");
    const r = await processPayouts(db, chain, { ...cfg, limits: { ...limits, perTx: "1000" } });
    expect(r.paused).toBe("per-exchange limit");
    expect(r.sent).toEqual([]);
    expect((await exchangePaused(db)).paused).toBe(true);
  });

  it("keeps payout attempts append-only", async () => {
    const chain = memoryChain({ hot: units(10_000), reserve: 0n });
    await requestExchange("10");
    await processPayouts(db, chain, cfg);
    await expect(db.query("UPDATE payout_attempts SET amount = 1")).rejects.toThrow(/APPEND_ONLY/);
    await expect(db.query("DELETE FROM payout_attempts")).rejects.toThrow(/APPEND_ONLY/);
  });

  it("refuses to run against mainnet", async () => {
    const chain = { ...memoryChain({ hot: 0n, reserve: 0n }), genesisHash: async () => GENESIS.mainnet } as PayoutChain;
    await expect(assertNotMainnet(chain)).rejects.toThrow(/mainnet/);
    const fake = { ...memoryChain({ hot: 0n, reserve: 0n, network: "devnet" }) } as PayoutChain;
    await expect(assertNotMainnet(fake)).rejects.toThrow(/not devnet/);
  });
});

describe("rpcChain", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("builds a signed Token-2022 transfer with memo for the payout address", async () => {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const kp = (await crypto.subtle.generateKey("Ed25519", true, ["sign"])) as CryptoKeyPair;
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
    const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
    const hot = await createKeyPairSignerFromBytes(new Uint8Array([...pkcs8.slice(-32), ...pub]));
    const blockhash = base58Encode(seed);
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const req = JSON.parse(String(init.body)) as { id: number; method: string };
      const result =
        req.method === "getLatestBlockhash" ? { context: { slot: 1 }, value: { blockhash, lastValidBlockHeight: 1234 } } : req.method === "getGenesisHash" ? GENESIS.devnet : null;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), { headers: { "content-type": "application/json" } });
    });
    const validMint = base58Encode(crypto.getRandomValues(new Uint8Array(32)));
    const chain = await rpcChain({ rpcUrl: "http://rpc.test", network: "devnet", mint: validMint, reserveOwner: ADDR, hot });
    await assertNotMainnet(chain);
    const p = await chain.prepareTransfer({ to: ADDR, amount: units(25), memo: "maomall:exc_1" });
    expect(p.lastValidBlockHeight).toBe(1234n);

    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(p.wire));
    const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as unknown as {
      staticAccounts: string[];
      instructions: { programAddressIndex: number; data?: Uint8Array }[];
    };
    const programs = msg.instructions.map((i) => String(msg.staticAccounts[i.programAddressIndex]));
    expect(programs).toEqual(["ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"]);
    expect(new TextDecoder().decode(msg.instructions[2]!.data)).toBe("maomall:exc_1");
    // transferChecked：指令号 12，数量（u64 小端）和小数位数
    const data = msg.instructions[1]!.data!;
    expect(data[0]).toBe(12);
    expect(new DataView(data.buffer, data.byteOffset).getBigUint64(1, true)).toBe(units(25));
    expect(data[9]).toBe(8);
    expect(String(msg.staticAccounts[0])).toBe(hot.address);
    const sig = tx.signatures[hot.address]!;
    expect(await verifyEd25519(base58Decode(hot.address), new Uint8Array(tx.messageBytes), new Uint8Array(sig))).toBe(true);
    expect(base58Encode(new Uint8Array(sig))).toBe(p.signature);
  });
});
