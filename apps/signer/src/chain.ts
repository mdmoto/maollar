import { getAddMemoInstruction } from "@solana-program/memo";
import { findAssociatedTokenPda, getCreateAssociatedTokenIdempotentInstructionAsync } from "@solana-program/token-2022";
import {
  address,
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  signature as toSignature,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import {
  confirmReportIx,
  decodeProtocol,
  exchangeIx,
  harvestAndBurnIx,
  hexBytes,
  mintNextTierIx,
  programAddresses,
  reportIx,
  sha256,
  tierThresholdCents,
  TOKEN_2022,
  type ProtocolState,
} from "./program.js";

/**
 * 链上接口。签名服务只通过它接触链：生产用 Solana RPC，测试和本地开发用内存实现。
 * 2026-12-29 起发放走链上程序 programs/maollar-protocol（docs/06 §13.5）：
 * - 兑换调用程序的 `exchange`，从程序的发放金库转出，带链上连续序号；
 * - 发行由上报人上报销售额，等待期后确认，再由任何人触发铸币；
 * - 0.5% 转账费由任何人触发归集销毁。
 * 数量一律用最小单位（MAO 8 位小数，与账本的 8 位定点小数一一对应）。
 */
export const MAO_DECIMALS = 8;
export const TIER_UNITS = 100_000_000n * 10n ** 8n;
const SPL_MEMO_PROGRAM = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

export type Prepared = { signature: string; lastValidBlockHeight: bigint; wire: string };
export type TxStatus = { state: "confirmed" } | { state: "failed"; error: string } | { state: "unknown" };
export type { ProtocolState };

export interface PayoutChain {
  readonly network: string;
  readonly mint: string;
  readonly programId: string;
  readonly distributionVault: string;
  /** 兑换签名人（付手续费） */
  readonly exchanger: string;
  /** 上报人；没配置私钥时为 null，此时不上报销售额 */
  readonly reporter: string | null;
  /** 链的创世哈希，用来确认连的不是主网 */
  genesisHash(): Promise<string>;
  protocol(): Promise<ProtocolState>;
  balances(): Promise<{ mintSupply: bigint; distribution: bigint; feeVault: bigint; decimals: number }>;
  /** 链上当前时间（秒） */
  unixTime(): Promise<bigint>;
  /** 构建并签名，不广播；签名在广播前就确定，先写进发送记录 */
  prepareExchange(input: { seq: bigint; to: string; amount: bigint; ref: string }): Promise<Prepared>;
  prepareReport(input: { salesCents: bigint; logSize: bigint; logRootHex: string }): Promise<Prepared>;
  prepareConfirmReport(): Promise<Prepared>;
  prepareMintTier(index: bigint): Promise<Prepared>;
  prepareBurn(sources: string[]): Promise<Prepared>;
  /** 有扣留转账费的代币账户（最多 limit 个） */
  withheldAccounts(limit: number): Promise<string[]>;
  /** 只带一条 Memo 的交易（树头锚定） */
  prepareMemo(memo: string): Promise<Prepared>;
  send(wire: string): Promise<void>;
  status(signature: string): Promise<TxStatus>;
  blockHeight(): Promise<bigint>;
}

export const GENESIS = {
  mainnet: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  testnet: "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
};

/** Solana RPC 实现 */
export async function rpcChain(opts: {
  rpcUrl: string;
  network: string;
  programId: string;
  mint: string;
  exchanger: KeyPairSigner;
  reporter?: KeyPairSigner | null;
}): Promise<PayoutChain> {
  const rpc = createSolanaRpc(opts.rpcUrl);
  const mint = address(opts.mint);
  const pa = await programAddresses(opts.programId);
  const ata = async (owner: Address) => (await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_2022 }))[0];

  /** 兑换签名人付手续费并签名，不广播 */
  async function build(instructions: Instruction[]): Promise<Prepared> {
    const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(opts.exchanger, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    const signed = await signTransactionMessageWithSigners(message);
    return {
      signature: getSignatureFromTransaction(signed),
      lastValidBlockHeight: BigInt(blockhash.lastValidBlockHeight),
      wire: getBase64EncodedWireTransaction(signed),
    };
  }
  const tokenAmount = async (acc: Address) => {
    try {
      return BigInt((await rpc.getTokenAccountBalance(acc, { commitment: "confirmed" }).send()).value.amount);
    } catch {
      return 0n;
    }
  };

  return {
    network: opts.network,
    mint: opts.mint,
    programId: opts.programId,
    distributionVault: pa.distributionVault,
    exchanger: opts.exchanger.address,
    reporter: opts.reporter?.address ?? null,
    async genesisHash() {
      return String(await rpc.getGenesisHash().send());
    },
    async protocol() {
      const { value } = await rpc.getAccountInfo(pa.protocol, { encoding: "base64", commitment: "confirmed" }).send();
      if (!value) throw new Error(`protocol account ${pa.protocol} not found (program not initialized?)`);
      const bytes = Uint8Array.from(atob(String(value.data[0])), (c) => c.charCodeAt(0));
      const s = decodeProtocol(bytes);
      if (s.mint !== mint) throw new Error(`protocol mint ${s.mint} does not match MAO_MINT ${mint}`);
      return s;
    },
    async balances() {
      const supply = (await rpc.getTokenSupply(mint, { commitment: "confirmed" }).send()).value;
      return { mintSupply: BigInt(supply.amount), decimals: supply.decimals, distribution: await tokenAmount(pa.distributionVault), feeVault: await tokenAmount(pa.feeVault) };
    },
    async unixTime() {
      const slot = await rpc.getSlot({ commitment: "confirmed" }).send();
      const t = await rpc.getBlockTime(slot).send();
      return t === null ? BigInt(Math.floor(Date.now() / 1000)) : BigInt(t);
    },
    async prepareExchange({ seq, to, amount, ref }) {
      const owner = address(to);
      const destination = await ata(owner);
      return build([
        await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: opts.exchanger, owner, mint, ata: destination, tokenProgram: TOKEN_2022 }),
        exchangeIx(pa, { exchanger: opts.exchanger, mint, destination, seq, amount, refHash: await sha256(ref) }),
        // 使用已部署多年的 SPL Memo v2 程序（这个包默认的是新的地址）
        getAddMemoInstruction({ memo: `maomall:${ref}` }, { programAddress: SPL_MEMO_PROGRAM }),
      ]);
    },
    async prepareReport({ salesCents, logSize, logRootHex }) {
      if (!opts.reporter) throw new Error("no reporter key configured");
      return build([reportIx(pa, { reporter: opts.reporter, salesCents, logSize, logRoot: hexBytes(logRootHex) })]);
    },
    async prepareConfirmReport() {
      return build([confirmReportIx(pa)]);
    },
    async prepareMintTier(index) {
      return build([mintNextTierIx(pa, mint, index)]);
    },
    async prepareBurn(sources) {
      return build([harvestAndBurnIx(pa, mint, sources.map((s) => address(s)))]);
    },
    async withheldAccounts(limit) {
      const accounts = await rpc
        .getProgramAccounts(TOKEN_2022, {
          encoding: "jsonParsed",
          commitment: "confirmed",
          filters: [{ memcmp: { offset: 0n, bytes: mint as never, encoding: "base58" } }],
        })
        .send();
      type Parsed = { parsed?: { info?: { extensions?: { extension: string; state?: { withheldAmount?: number | string } }[] } } };
      const out: string[] = [];
      for (const a of accounts as unknown as { pubkey: string; account: { data: Parsed } }[]) {
        const fee = a.account.data.parsed?.info?.extensions?.find((x) => x.extension === "transferFeeAmount");
        if (fee && BigInt(fee.state?.withheldAmount ?? 0) > 0n) out.push(String(a.pubkey));
        if (out.length >= limit) break;
      }
      return out;
    },
    async prepareMemo(memo) {
      return build([getAddMemoInstruction({ memo }, { programAddress: SPL_MEMO_PROGRAM })]);
    },
    async send(wire) {
      await rpc.sendTransaction(wire as never, { encoding: "base64", preflightCommitment: "confirmed" }).send();
    },
    async status(sig) {
      const { value } = await rpc.getSignatureStatuses([toSignature(sig)], { searchTransactionHistory: true }).send();
      const s = value[0];
      if (!s) return { state: "unknown" };
      if (s.err) return { state: "failed", error: JSON.stringify(s.err, (_k, v) => (typeof v === "bigint" ? String(v) : v)) };
      return s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" ? { state: "confirmed" } : { state: "unknown" };
    },
    async blockHeight() {
      return BigInt(await rpc.getBlockHeight({ commitment: "confirmed" }).send());
    },
  };
}

/**
 * 内存实现：测试和本地开发用。按链上程序的规则模拟（序号、上限、时间窗、暂停、上报等待期、
 * 档位、0.5% 扣留与销毁），并可以模拟交易丢失、执行失败。
 */
export function memoryChain(init: { network?: string; tiersMinted?: number; distribution?: bigint; maxPerTx?: bigint; maxPerWindow?: bigint; reportDelaySecs?: bigint; withReporter?: boolean } = {}) {
  let height = 100n;
  let n = 0;
  type Tx = { kind: "exchange" | "memo" | "report" | "confirm" | "mint" | "burn"; args: Record<string, unknown>; landed: boolean; error?: string | undefined };
  const txs = new Map<string, Tx>();
  const memos: string[] = [];
  const tiers = BigInt(init.tiersMinted ?? 1);
  const state: ProtocolState & { distributionBalance: bigint; feeVaultBalance: bigint; supply: bigint; withheld: Map<string, bigint>; received: Map<string, bigint>; clock: bigint } = {
    admin: "Admin11111111111111111111111111111111111111" as Address,
    reporter: "Reporter1111111111111111111111111111111111" as Address,
    exchanger: "Exchanger111111111111111111111111111111111" as Address,
    guardian: "Guardian11111111111111111111111111111111111" as Address,
    mint: "LocalMaoMint111111111111111111111111111111" as Address,
    distributionVault: "DistributionVau1t11111111111111111111111111" as Address,
    feeVault: "FeeVau1t1111111111111111111111111111111111" as Address,
    tiersMinted: tiers,
    confirmedSalesCents: tiers >= 1n ? tierThresholdCents(tiers) : 0n,
    confirmedLogSize: 0n,
    pendingSalesCents: 0n,
    pendingLogSize: 0n,
    pendingReportedAt: 0n,
    hasPendingReport: false,
    reportDelaySecs: init.reportDelaySecs ?? 3600n,
    exchangePaused: false,
    nextExchangeSeq: 0n,
    maxExchangePerTx: init.maxPerTx ?? 10_000n * 10n ** 8n,
    maxExchangePerWindow: init.maxPerWindow ?? 1_000_000n * 10n ** 8n,
    windowSecs: 86_400n,
    windowStart: 0n,
    windowUsed: 0n,
    totalExchanged: 0n,
    totalBurned: 0n,
    distributionBalance: init.distribution ?? tiers * TIER_UNITS,
    feeVaultBalance: 0n,
    supply: (1n + tiers) * TIER_UNITS,
    withheld: new Map(),
    received: new Map(),
    clock: 1_800_000_000n,
  };
  const behaviour = { drop: false, fail: null as string | null };
  const custom = (code: number) => `{"InstructionError":[1,{"Custom":${code}}]}`;
  const fee = (amount: bigint) => (amount * 50n + 9_999n) / 10_000n;

  function apply(t: Tx): string | undefined {
    const a = t.args;
    switch (t.kind) {
      case "memo":
        memos.push(String(a.memo));
        return;
      case "exchange": {
        const amount = a.amount as bigint;
        if (state.exchangePaused) return custom(6017);
        if (a.seq !== state.nextExchangeSeq) return custom(6018);
        if (amount <= 0n) return custom(6019);
        if (amount > state.maxExchangePerTx) return custom(6020);
        if (state.clock >= state.windowStart + state.windowSecs) {
          state.windowStart = state.clock;
          state.windowUsed = 0n;
        }
        if (state.windowUsed + amount > state.maxExchangePerWindow) return custom(6021);
        if (state.distributionBalance < amount) return '{"InstructionError":[1,{"Custom":1}]}';
        const to = String(a.to);
        const f = fee(amount);
        state.distributionBalance -= amount;
        state.received.set(to, (state.received.get(to) ?? 0n) + amount - f);
        state.withheld.set(to, (state.withheld.get(to) ?? 0n) + f);
        state.windowUsed += amount;
        state.nextExchangeSeq += 1n;
        state.totalExchanged += amount;
        return;
      }
      case "report": {
        const sales = a.salesCents as bigint;
        const size = a.logSize as bigint;
        const minSales = state.hasPendingReport ? state.pendingSalesCents : state.confirmedSalesCents;
        const minSize = state.hasPendingReport ? state.pendingLogSize : state.confirmedLogSize;
        if (sales < minSales) return custom(6011);
        if (size < minSize || size <= state.confirmedLogSize) return custom(6012);
        Object.assign(state, { pendingSalesCents: sales, pendingLogSize: size, pendingReportedAt: state.clock, hasPendingReport: true });
        return;
      }
      case "confirm":
        if (!state.hasPendingReport) return custom(6013);
        if (state.clock < state.pendingReportedAt + state.reportDelaySecs) return custom(6014);
        Object.assign(state, { confirmedSalesCents: state.pendingSalesCents, confirmedLogSize: state.pendingLogSize, hasPendingReport: false, pendingSalesCents: 0n, pendingLogSize: 0n, pendingReportedAt: 0n });
        return;
      case "mint": {
        const next = state.tiersMinted + 1n;
        if (a.index !== next) return custom(6015);
        if (state.confirmedSalesCents < tierThresholdCents(next)) return custom(6016);
        state.tiersMinted = next;
        state.distributionBalance += TIER_UNITS;
        state.supply += TIER_UNITS;
        return;
      }
      case "burn": {
        for (const s of a.sources as string[]) {
          state.feeVaultBalance += state.withheld.get(s) ?? 0n;
          state.withheld.delete(s);
        }
        if (state.feeVaultBalance === 0n) return custom(6023);
        state.supply -= state.feeVaultBalance;
        state.totalBurned += state.feeVaultBalance;
        state.feeVaultBalance = 0n;
        return;
      }
    }
  }

  function prepare(kind: Tx["kind"], args: Record<string, unknown>): Prepared {
    const signature = `${kind}${++n}`.padEnd(64, "x");
    txs.set(signature, { kind, args, landed: false });
    return { signature, lastValidBlockHeight: height + 150n, wire: signature };
  }

  const chain: PayoutChain & {
    state: typeof state;
    behaviour: typeof behaviour;
    memos: string[];
    advance(blocks: number): void;
    tick(secs: bigint): void;
  } = {
    network: init.network ?? "localnet",
    mint: state.mint,
    programId: "MaoProgram111111111111111111111111111111111",
    distributionVault: state.distributionVault,
    exchanger: state.exchanger,
    reporter: init.withReporter === false ? null : state.reporter,
    state,
    behaviour,
    memos,
    async genesisHash() {
      return "LocalGenesis1111111111111111111111111111111";
    },
    async protocol() {
      const { distributionBalance: _d, feeVaultBalance: _f, supply: _s, withheld: _w, received: _r, clock: _c, ...p } = state;
      return { ...p };
    },
    async balances() {
      return { mintSupply: state.supply, distribution: state.distributionBalance, feeVault: state.feeVaultBalance, decimals: MAO_DECIMALS };
    },
    async unixTime() {
      return state.clock;
    },
    async prepareExchange({ seq, to, amount, ref }) {
      return prepare("exchange", { seq, to, amount, ref });
    },
    async prepareReport(x) {
      if (!chain.reporter) throw new Error("no reporter key configured");
      return prepare("report", x);
    },
    async prepareConfirmReport() {
      return prepare("confirm", {});
    },
    async prepareMintTier(index) {
      return prepare("mint", { index });
    },
    async prepareBurn(sources) {
      return prepare("burn", { sources });
    },
    async withheldAccounts(limit) {
      return [...state.withheld.entries()].filter(([, v]) => v > 0n).map(([k]) => k).slice(0, limit);
    },
    async prepareMemo(memo) {
      return prepare("memo", { memo });
    },
    async send(wire) {
      const t = txs.get(wire)!;
      if (behaviour.drop || t.landed) return;
      if (behaviour.fail && t.kind === "exchange") {
        t.error = behaviour.fail;
        t.landed = true;
        return;
      }
      t.error = apply(t);
      t.landed = true;
    },
    async status(sig) {
      const t = txs.get(sig);
      if (!t || !t.landed) return { state: "unknown" };
      return t.error ? { state: "failed", error: t.error } : { state: "confirmed" };
    },
    async blockHeight() {
      return height;
    },
    advance(blocks) {
      height += BigInt(blocks);
    },
    tick(secs) {
      state.clock += secs;
    },
  };
  return chain;
}
