/**
 * 在 Solana Devnet 上部署好链上程序之后，创建 MAO 并初始化程序（docs/06 §13.5、programs/maollar-protocol/README.md）。
 * 只能连 Devnet，连到主网会直接退出。
 *
 * 先部署程序（在 programs/maollar-protocol 里，用你自己的 Solana CLI 钥匙作为升级权限）：
 *   solana-keygen new -o target/deploy/maollar_protocol-keypair.json   # 只第一次
 *   ./scripts/sync-program-id.sh && cargo build-sbf
 *   solana program deploy target/deploy/maollar_protocol.so --program-id target/deploy/maollar_protocol-keypair.json -u devnet
 * 然后：
 *   MAO_PROGRAM_ID=<程序地址> pnpm --filter @maollar/signer devnet:setup
 *   可选参数：--delay 600（上报等待期，秒）--per-tx 5000 --per-window 1000000（MAO）--keypair ~/.config/solana/id.json
 *
 * 做的事：
 * 1. 在 apps/signer/.devnet/ 生成（或复用）Devnet 钥匙：admin、reporter、exchanger、guardian、team（创世持有人）、mint。
 *    这个目录已加入 .gitignore，钥匙永远不进仓库。主网的管理员和升级权限用多签（docs/07 A27），不用这个脚本。
 * 2. 领取 Devnet 测试 SOL（失败时提示去 https://faucet.solana.com 手动领取）。
 * 3. 创建 Token-2022 的 MAO：8 位小数，不设冻结权限，转账扣 0.5%、费率以后不能改，扣留费只能由程序提取；
 *    铸出创世 1 亿枚到 team，再把铸币权限交给程序。
 * 4. 用升级权限调用程序的 initialize。之后的档位由签名服务上报销售额、确认、铸币。
 * 5. 生成树头签名密钥（锚定用），打印接口和签名服务要用的配置。
 */
import { getCreateAccountInstruction } from "@solana-program/system";
import {
  AuthorityType,
  extension,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getInitializeMintInstruction,
  getInitializeTransferFeeConfigInstruction,
  getMintSize,
  getMintToCheckedInstruction,
  getSetAuthorityInstruction,
  TOKEN_2022_PROGRAM_ADDRESS,
} from "@solana-program/token-2022";
import {
  address,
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
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GENESIS, MAO_DECIMALS } from "../src/chain.js";
import { initializeIx, programAddresses } from "../src/program.js";

const RPC = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
const WS = RPC.replace(/^http/, "ws");
const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : def;
};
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

const PROGRAM_ID = process.env.MAO_PROGRAM_ID ?? arg("program", "");
if (!PROGRAM_ID) throw new Error("请先部署链上程序，并用 MAO_PROGRAM_ID=<程序地址> 运行（见文件开头的说明）");
const programInfo = (await rpc.getAccountInfo(address(PROGRAM_ID), { encoding: "base64" }).send()).value;
if (!programInfo?.executable) throw new Error(`Devnet 上找不到已部署的程序 ${PROGRAM_ID}`);
const pa = await programAddresses(PROGRAM_ID);

const upgradeFile = arg("keypair", join(homedir(), ".config", "solana", "id.json"));
const upgradeAuthority = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(upgradeFile, "utf8")) as number[]));
const admin = await keypair("admin");
const reporter = await keypair("reporter");
const exchanger = await keypair("exchanger");
const guardian = await keypair("guardian");
const team = await keypair("team");
const mint = await keypair("mint");
await fund(upgradeAuthority, 2);
await fund(exchanger, 1);

const tokenProgram = TOKEN_2022_PROGRAM_ADDRESS;
const [teamAta] = await findAssociatedTokenPda({ owner: team.address, mint: mint.address, tokenProgram });

if (!(await rpc.getAccountInfo(mint.address, { encoding: "base64" }).send()).value) {
  // 只用来算账户大小；全零地址在链上表示"没有"
  const fee = extension("TransferFeeConfig", {
    transferFeeConfigAuthority: address("11111111111111111111111111111111"),
    withdrawWithheldAuthority: pa.protocol,
    withheldAmount: 0n,
    olderTransferFee: { epoch: 0n, maximumFee: MAX_FEE, transferFeeBasisPoints: FEE_BPS },
    newerTransferFee: { epoch: 0n, maximumFee: MAX_FEE, transferFeeBasisPoints: FEE_BPS },
  });
  const space = BigInt(getMintSize([fee]));
  const rent = await rpc.getMinimumBalanceForRentExemption(space).send();
  const sig = await send(upgradeAuthority, [
    getCreateAccountInstruction({ payer: upgradeAuthority, newAccount: mint, lamports: rent, space, programAddress: tokenProgram }),
    getInitializeTransferFeeConfigInstruction({
      mint: mint.address,
      transferFeeConfigAuthority: null,
      withdrawWithheldAuthority: pa.protocol,
      transferFeeBasisPoints: FEE_BPS,
      maximumFee: MAX_FEE,
    }),
    getInitializeMintInstruction({ mint: mint.address, decimals: MAO_DECIMALS, mintAuthority: upgradeAuthority.address, freezeAuthority: null }),
    await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: upgradeAuthority, owner: team.address, mint: mint.address, ata: teamAta, tokenProgram }),
    getMintToCheckedInstruction({ mint: mint.address, token: teamAta, mintAuthority: upgradeAuthority, amount: PER_TIER, decimals: MAO_DECIMALS }),
    getSetAuthorityInstruction({ owned: mint.address, owner: upgradeAuthority, authorityType: AuthorityType.MintTokens, newAuthority: pa.protocol }),
  ]);
  console.log(`已创建 MAO（Token-2022，${MAO_DECIMALS} 位小数，转账扣 ${FEE_BPS / 100}%，费率不可再改）：${mint.address}
  创世 1 亿枚已铸给 team，铸币权限已交给程序  tx ${sig}`);
}

if (!(await rpc.getAccountInfo(pa.protocol, { encoding: "base64" }).send()).value) {
  const ix = await initializeIx(pa, {
    upgradeAuthority,
    mint: mint.address,
    genesisTokenAccount: teamAta,
    params: {
      admin: admin.address,
      reporter: reporter.address,
      exchanger: exchanger.address,
      guardian: guardian.address,
      reportDelaySecs: BigInt(arg("delay", "600")),
      maxExchangePerTx: BigInt(arg("per-tx", "5000")) * UNIT,
      maxExchangePerWindow: BigInt(arg("per-window", "1000000")) * UNIT,
      windowSecs: 86_400n,
    },
  });
  const sig = await send(upgradeAuthority, [ix]);
  console.log(`程序已初始化  tx ${sig}`);
} else {
  console.log("程序已经初始化过，跳过");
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
  MAO_PROGRAM_ID = "${PROGRAM_ID}"
  MAO_MINT = "${mint.address}"
  MAO_RESERVE_ADDRESS = "${pa.distributionVault}"   # 程序的发放金库（接口公开展示用）
  MAO_HOT_ADDRESS = "${exchanger.address}"          # 兑换签名人（接口公开展示用）

签名服务的私钥（只设在签名服务上）：
  wrangler secret put SIGNER_SECRET_KEY < apps/signer/.devnet/exchanger.json
  wrangler secret put SIGNER_REPORTER_KEY < apps/signer/.devnet/reporter.json
  树头签名私钥：把 apps/signer/.devnet/tree-head.json 里的 pkcs8 值用 wrangler secret put TREE_HEAD_KEY 设置
admin.json、guardian.json、team.json 留在你自己的电脑上，不要上传。

浏览器查看：https://explorer.solana.com/address/${mint.address}?cluster=devnet
`);
