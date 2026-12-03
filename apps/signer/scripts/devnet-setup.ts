/**
 * 在 Solana Devnet 上创建演示用的 MAO（docs/06 §13.5）。只能连 Devnet，连到主网会直接退出。
 *
 *   pnpm --filter @maollar/signer devnet:setup            # 默认按第 1 档发行 1 亿枚
 *   pnpm --filter @maollar/signer devnet:setup -- --tiers 2 --float 100000
 *
 * 做的事：
 * 1. 在 apps/signer/.devnet/ 生成（或复用）四把 Devnet 钥匙：authority（铸币和手续费权限）、reserve（储备）、hot（热钱包）、mint。
 *    这个目录已加入 .gitignore，钥匙永远不进仓库。主网的权限用多签和硬件钥匙（docs/07 A27），不用这个脚本。
 * 2. 领取 Devnet 测试 SOL（失败时提示去 https://faucet.solana.com 手动领取）。
 * 3. 创建 Token-2022 的 MAO：8 位小数，转账扣 0.5%（docs/03），不设冻结权限。
 * 4. 按档位铸造：每档 1 亿枚，其中 --float 枚给热钱包用于日常兑换，其余进储备。
 * 5. 生成树头签名密钥（锚定用）。
 * 6. 打印接口和签名服务要用的配置。
 */
import { getCreateAccountInstruction } from "@solana-program/system";
import {
  extension,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getInitializeMintInstruction,
  getInitializeTransferFeeConfigInstruction,
  getMintSize,
  getMintToCheckedInstruction,
  TOKEN_2022_PROGRAM_ADDRESS,
} from "@solana-program/token-2022";
import {
  airdropFactory,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  getSignatureFromTransaction,
  lamports,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GENESIS, MAO_DECIMALS } from "../src/chain.js";

const RPC = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
const WS = RPC.replace(/^http/, "ws");
const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : def;
};
const TIERS = Number(arg("tiers", "1"));
const FLOAT = BigInt(arg("float", "100000"));
const UNIT = 10n ** BigInt(MAO_DECIMALS);
const PER_TIER = 100_000_000n * UNIT;
const FEE_BPS = 50;
/** docs/03：maximumFee 技术上不能为 0；这里设为 u64 最大值，即不封顶，按 0.5% 扣 */
const MAX_FEE = 2n ** 64n - 1n;

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", ".devnet");
mkdirSync(dir, { recursive: true, mode: 0o700 });

async function keypair(name: string): Promise<KeyPairSigner> {
  const file = join(dir, `${name}.json`);
  if (!existsSync(file)) {
    const kp = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
    const seed = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey)).slice(-32);
    const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
    writeFileSync(file, JSON.stringify([...seed, ...pub]), { mode: 0o600 });
  }
  return createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(file, "utf8")) as number[]));
}

const rpc = createSolanaRpc(RPC);
const rpcSubscriptions = createSolanaRpcSubscriptions(WS);
const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions });

async function send(payer: KeyPairSigner, instructions: Instruction[]) {
  const { value: blockhash } = await rpc.getLatestBlockhash().send();
  const tx = await signTransactionMessageWithSigners(
    pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    ),
  );
  await sendAndConfirm(tx as never, { commitment: "confirmed" });
  return getSignatureFromTransaction(tx);
}

async function fund(who: KeyPairSigner, sol: number) {
  const have = (await rpc.getBalance(who.address).send()).value;
  if (have >= BigInt(sol * 1e9) / 2n) return;
  try {
    await airdropFactory({ rpc, rpcSubscriptions })({ recipientAddress: who.address, lamports: lamports(BigInt(sol * 1e9)), commitment: "confirmed" });
  } catch {
    console.error(`\n领取测试 SOL 失败（Devnet 水龙头经常限流）。请打开 https://faucet.solana.com ，给 ${who.address} 领 ${sol} SOL 后重新运行。\n`);
    process.exit(1);
  }
}

const genesis = String(await rpc.getGenesisHash().send());
if (genesis === GENESIS.mainnet) throw new Error("这是主网。本脚本只用于 Devnet。");
if (genesis !== GENESIS.devnet && !process.env.ALLOW_LOCALNET) throw new Error(`RPC 不是 Devnet（genesis ${genesis}）`);

const authority = await keypair("authority");
const reserve = await keypair("reserve");
const hot = await keypair("hot");
const mint = await keypair("mint");
await fund(authority, 2);
await fund(hot, 1);

const tokenProgram = TOKEN_2022_PROGRAM_ADDRESS;
const ata = async (owner: KeyPairSigner) => (await findAssociatedTokenPda({ owner: owner.address, mint: mint.address, tokenProgram }))[0];

if (!(await rpc.getAccountInfo(mint.address, { encoding: "base64" }).send()).value) {
  const fee = extension("TransferFeeConfig", {
    transferFeeConfigAuthority: authority.address,
    withdrawWithheldAuthority: authority.address,
    withheldAmount: 0n,
    olderTransferFee: { epoch: 0n, maximumFee: MAX_FEE, transferFeeBasisPoints: FEE_BPS },
    newerTransferFee: { epoch: 0n, maximumFee: MAX_FEE, transferFeeBasisPoints: FEE_BPS },
  });
  const space = BigInt(getMintSize([fee]));
  const rent = await rpc.getMinimumBalanceForRentExemption(space).send();
  const sig = await send(authority, [
    getCreateAccountInstruction({ payer: authority, newAccount: mint, lamports: rent, space, programAddress: tokenProgram }),
    getInitializeTransferFeeConfigInstruction({
      mint: mint.address,
      transferFeeConfigAuthority: authority.address,
      withdrawWithheldAuthority: authority.address,
      transferFeeBasisPoints: FEE_BPS,
      maximumFee: MAX_FEE,
    }),
    getInitializeMintInstruction({ mint: mint.address, decimals: MAO_DECIMALS, mintAuthority: authority.address, freezeAuthority: null }),
  ]);
  console.log(`已创建 MAO（Token-2022，${MAO_DECIMALS} 位小数，转账扣 ${FEE_BPS / 100}%）：${mint.address}  tx ${sig}`);
}

const reserveAta = await ata(reserve);
const hotAta = await ata(hot);
await send(authority, [
  await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: authority, owner: reserve.address, mint: mint.address, ata: reserveAta, tokenProgram }),
  await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: authority, owner: hot.address, mint: mint.address, ata: hotAta, tokenProgram }),
]);

const supply = BigInt((await rpc.getTokenSupply(mint.address).send()).value.amount);
const target = BigInt(TIERS) * PER_TIER;
if (supply < target) {
  const missing = target - supply;
  const toHot = FLOAT * UNIT < missing ? FLOAT * UNIT : missing;
  const ixs: Instruction[] = [];
  if (toHot > 0n) ixs.push(getMintToCheckedInstruction({ mint: mint.address, token: hotAta, mintAuthority: authority, amount: toHot, decimals: MAO_DECIMALS }));
  if (missing - toHot > 0n) ixs.push(getMintToCheckedInstruction({ mint: mint.address, token: reserveAta, mintAuthority: authority, amount: missing - toHot, decimals: MAO_DECIMALS }));
  const sig = await send(authority, ixs);
  console.log(`已铸造到第 ${TIERS} 档：热钱包 ${toHot / UNIT} 枚，储备 ${(missing - toHot) / UNIT} 枚  tx ${sig}`);
} else {
  console.log(`链上已有 ${supply / UNIT} 枚，不需要再铸造`);
}

// 树头签名密钥（Ed25519）：私钥只给签名服务，公钥公开在接口上
const treeFile = join(dir, "tree-head.json");
if (!existsSync(treeFile)) {
  const kp = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const b64 = (b: ArrayBuffer) => Buffer.from(b).toString("base64url");
  writeFileSync(
    treeFile,
    JSON.stringify({ keyId: `tree-${new Date().toISOString().slice(0, 10)}`, pkcs8: b64(await crypto.subtle.exportKey("pkcs8", kp.privateKey)), publicKey: b64(await crypto.subtle.exportKey("raw", kp.publicKey)) }),
    { mode: 0o600 },
  );
}
const tree = JSON.parse(readFileSync(treeFile, "utf8")) as { keyId: string; pkcs8: string; publicKey: string };

console.log(`
接口（apps/api）和签名服务（apps/signer）的配置：
  TREE_HEAD_KEY_ID = "${tree.keyId}"
  TREE_HEAD_PUBLIC_KEY = "${tree.publicKey}"     # 只配在接口上（公开值）
  EXCHANGE_NETWORK = "devnet"
  MAO_MINT = "${mint.address}"
  MAO_RESERVE_ADDRESS = "${reserve.address}"
  MAO_HOT_ADDRESS = "${hot.address}"

签名服务的热钱包私钥（只设在签名服务上）：
  wrangler secret put SIGNER_SECRET_KEY < apps/signer/.devnet/hot.json
  树头签名私钥：把 apps/signer/.devnet/tree-head.json 里的 pkcs8 值用 wrangler secret put TREE_HEAD_KEY 设置

浏览器查看：https://explorer.solana.com/address/${mint.address}?cluster=devnet
`);
