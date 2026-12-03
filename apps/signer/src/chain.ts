import { getAddMemoInstruction } from "@solana-program/memo";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getTransferCheckedInstruction,
  TOKEN_2022_PROGRAM_ADDRESS,
} from "@solana-program/token-2022";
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
  type KeyPairSigner,
} from "@solana/kit";

/**
 * 链上发放。签名服务只通过这个接口接触链：生产用 Solana RPC，测试和本地开发用内存实现。
 * 数量一律用最小单位（MAO 8 位小数，与账本的 8 位定点小数一一对应）。
 */
export const MAO_DECIMALS = 8;
const SPL_MEMO_PROGRAM = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

export type Prepared = { signature: string; lastValidBlockHeight: bigint; wire: string };
export type TxStatus = { state: "confirmed" } | { state: "failed"; error: string } | { state: "unknown" };

export interface PayoutChain {
  readonly network: string;
  readonly mint: string;
  readonly hotOwner: string;
  /** 链的创世哈希，用来确认连的不是主网 */
  genesisHash(): Promise<string>;
  /** 构建并签名一笔转账，不广播；签名在广播前就确定，先写进发送记录 */
  prepareTransfer(input: { to: string; amount: bigint; memo: string }): Promise<Prepared>;
  /** 只带一条 Memo 的交易（树头锚定），同样先签名、后广播 */
  prepareMemo(memo: string): Promise<Prepared>;
  send(wire: string): Promise<void>;
  status(signature: string): Promise<TxStatus>;
  blockHeight(): Promise<bigint>;
  balances(): Promise<{ mintSupply: bigint; reserve: bigint; hot: bigint; decimals: number }>;
  /** 热钱包代币账户最近的交易：减少余额的（发出）和增加余额的（补充） */
  recentMovements(limit: number): Promise<{ signature: string; delta: bigint }[]>;
}

export const GENESIS = {
  mainnet: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  testnet: "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
};

/** Solana RPC 实现（Token-2022，带转账手续费扩展的 MAO） */
export async function rpcChain(opts: { rpcUrl: string; network: string; mint: string; reserveOwner: string; hot: KeyPairSigner }): Promise<PayoutChain> {
  const rpc = createSolanaRpc(opts.rpcUrl);
  const mint = address(opts.mint);
  const tokenProgram = TOKEN_2022_PROGRAM_ADDRESS;
  const ata = async (owner: Address) => (await findAssociatedTokenPda({ owner, mint, tokenProgram }))[0];
  const hotAta = await ata(opts.hot.address);
  const reserveAta = await ata(address(opts.reserveOwner));
  /** 热钱包付手续费并签名，不广播 */
  async function build(instructions: Parameters<typeof appendTransactionMessageInstructions>[0]): Promise<Prepared> {
    const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(opts.hot, m),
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
      return BigInt((await rpc.getTokenAccountBalance(acc).send()).value.amount);
    } catch {
      return 0n;
    }
  };

  return {
    network: opts.network,
    mint: opts.mint,
    hotOwner: opts.hot.address,
    async genesisHash() {
      return String(await rpc.getGenesisHash().send());
    },
    async prepareMemo(memo) {
      return build([getAddMemoInstruction({ memo }, { programAddress: SPL_MEMO_PROGRAM })]);
    },
    async prepareTransfer({ to, amount, memo }) {
      const owner = address(to);
      const destination = await ata(owner);
      return build([
        await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: opts.hot, owner, mint, ata: destination, tokenProgram }),
        getTransferCheckedInstruction({ source: hotAta, mint, destination, authority: opts.hot, amount, decimals: MAO_DECIMALS }),
        // 使用已部署多年的 SPL Memo v2 程序（这个包默认的是新的地址）
        getAddMemoInstruction({ memo }, { programAddress: SPL_MEMO_PROGRAM }),
      ]);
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
    async balances() {
      const supply = (await rpc.getTokenSupply(mint).send()).value;
      return { mintSupply: BigInt(supply.amount), decimals: supply.decimals, reserve: await tokenAmount(reserveAta), hot: await tokenAmount(hotAta) };
    },
    async recentMovements(limit) {
      const sigs = await rpc.getSignaturesForAddress(hotAta, { limit }).send();
      const out: { signature: string; delta: bigint }[] = [];
      for (const s of sigs) {
        if (s.err) continue;
        const tx = await rpc.getTransaction(s.signature, { maxSupportedTransactionVersion: 0, encoding: "json" }).send();
        if (!tx?.meta) continue;
        const keys = tx.transaction.message.accountKeys.map(String);
        const idx = keys.indexOf(hotAta);
        const pick = (list: readonly { accountIndex: number; uiTokenAmount: { amount: string } }[] | null | undefined) =>
          BigInt(list?.find((b) => b.accountIndex === idx)?.uiTokenAmount.amount ?? "0");
        out.push({ signature: String(s.signature), delta: pick(tx.meta.postTokenBalances) - pick(tx.meta.preTokenBalances) });
      }
      return out;
    },
  };
}

/** 内存实现：测试和本地开发用，可以模拟交易失败、过期和未授权的转出 */
export function memoryChain(init: { hot: bigint; reserve: bigint; network?: string }) {
  let height = 100n;
  let seq = 0;
  const txs = new Map<string, { to: string; amount: bigint; landed: boolean; error?: string; memo?: string }>();
  const memos: string[] = [];
  const movements: { signature: string; delta: bigint }[] = [];
  const state = { hot: init.hot, reserve: init.reserve, supply: init.hot + init.reserve, received: new Map<string, bigint>() };
  const behaviour = { drop: false, fail: null as string | null };
  const chain: PayoutChain & {
    state: typeof state;
    behaviour: typeof behaviour;
    memos: string[];
    advance(blocks: number): void;
    steal(amount: bigint): void;
    refill(amount: bigint): void;
  } = {
    network: init.network ?? "localnet",
    mint: "LocalMaoMint111111111111111111111111111111",
    hotOwner: "HotWa11et1111111111111111111111111111111111",
    state,
    behaviour,
    memos,
    async genesisHash() {
      return "LocalGenesis1111111111111111111111111111111";
    },
    async prepareTransfer({ to, amount }) {
      const signature = `sig${++seq}`.padEnd(64, "x");
      txs.set(signature, { to, amount, landed: false });
      return { signature, lastValidBlockHeight: height + 150n, wire: signature };
    },
    async prepareMemo(memo) {
      const signature = `memo${++seq}`.padEnd(64, "x");
      txs.set(signature, { to: "", amount: 0n, landed: false, memo });
      return { signature, lastValidBlockHeight: height + 150n, wire: signature };
    },
    async send(wire) {
      const t = txs.get(wire)!;
      if (behaviour.drop) return;
      if (t.memo !== undefined) {
        t.landed = true;
        memos.push(t.memo);
        return;
      }
      if (behaviour.fail) {
        t.error = behaviour.fail;
        t.landed = true;
        return;
      }
      if (state.hot < t.amount) {
        t.error = "insufficient funds";
        t.landed = true;
        return;
      }
      state.hot -= t.amount;
      state.received.set(t.to, (state.received.get(t.to) ?? 0n) + t.amount);
      t.landed = true;
      movements.unshift({ signature: wire, delta: -t.amount });
    },
    async status(sig) {
      const t = txs.get(sig);
      if (!t || !t.landed) return { state: "unknown" };
      return t.error ? { state: "failed", error: t.error } : { state: "confirmed" };
    },
    async blockHeight() {
      return height;
    },
    async balances() {
      return { mintSupply: state.supply, reserve: state.reserve, hot: state.hot, decimals: MAO_DECIMALS };
    },
    async recentMovements(limit) {
      return movements.slice(0, limit);
    },
    advance(blocks) {
      height += BigInt(blocks);
    },
    steal(amount) {
      state.hot -= amount;
      movements.unshift({ signature: `theft${++seq}`.padEnd(64, "x"), delta: -amount });
    },
    refill(amount) {
      state.reserve -= amount;
      state.hot += amount;
      movements.unshift({ signature: `refill${++seq}`.padEnd(64, "x"), delta: amount });
    },
  };
  return chain;
}
