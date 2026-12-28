import { fromPostgresJs, POSTGRES_JS_OPTIONS } from "@maollar/core";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import postgres from "postgres";
import { rpcChain } from "./chain.js";
import { anchorTreeHead, importTreeKey } from "./anchor.js";
import { assertNotMainnet, burnFees, issuance, processPayouts, reconcile, type SignerConfig } from "./run.js";

/**
 * 兑换签名服务（独立的 Cloudflare Worker，docs/06 §13.5）。每分钟运行一次：经链上程序发放已预留的兑换、
 * 推进发行（上报、确认、铸币）、定期销毁扣留的转账费，然后对账、锚定树头。
 * 只有这里持有兑换签名人和上报人的私钥（`wrangler secret put`，绝不进仓库）。
 * 不对外提供任何写接口；fetch 只回答健康检查。
 */
type Env = {
  DB?: { connectionString: string };
  EXCHANGE_NETWORK?: string;
  SOLANA_RPC_URL?: string;
  MAO_MINT?: string;
  /** 链上程序地址（programs/maollar-protocol） */
  MAO_PROGRAM_ID?: string;
  /** 兑换签名人私钥（同时付手续费）：solana-keygen 格式的 64 字节 JSON 数组 */
  SIGNER_SECRET_KEY?: string;
  /** 上报人私钥（可选；不设则不上报销售额，由负责人手动上报） */
  SIGNER_REPORTER_KEY?: string;
  /** 与接口相同："最少,单笔上限,每人每日,全平台每日" */
  EXCHANGE_LIMITS?: string;
  /** 树头签名私钥（pkcs8 base64，`wrangler secret put`）和它的编号；公钥配在接口的 TREE_HEAD_PUBLIC_KEY */
  TREE_HEAD_KEY?: string;
  TREE_HEAD_KEY_ID?: string;
  /** 锚定间隔（小时），默认 24 */
  ANCHOR_EVERY_HOURS?: string;
};

function config(e: Env): SignerConfig {
  const [minimum = "1", perTx = "5000", perUserDay = "20000", platformDay = "1000000"] = (e.EXCHANGE_LIMITS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return { limits: { minimum, perTx, perUserDay, platformDay } };
}

async function run(e: Env) {
  if (e.EXCHANGE_NETWORK !== "devnet") return { skipped: "exchange is not enabled (only devnet is supported)" };
  if (!e.DB || !e.SOLANA_RPC_URL || !e.MAO_MINT || !e.MAO_PROGRAM_ID || !e.SIGNER_SECRET_KEY) throw new Error("signer is not fully configured");
  const key = (json: string) => createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(json) as number[]));
  const exchanger = await key(e.SIGNER_SECRET_KEY);
  const reporter = e.SIGNER_REPORTER_KEY ? await key(e.SIGNER_REPORTER_KEY) : null;
  const chain = await rpcChain({ rpcUrl: e.SOLANA_RPC_URL, network: "devnet", programId: e.MAO_PROGRAM_ID, mint: e.MAO_MINT, exchanger, reporter });
  await assertNotMainnet(chain);
  const sql = postgres(e.DB.connectionString, { ...POSTGRES_JS_OPTIONS, max: 2 });
  try {
    const db = fromPostgresJs(sql as never);
    const cfg = config(e);
    const payouts = await processPayouts(db, chain, cfg);
    // 发行和销毁互不影响，也不影响对账：各自出错只记日志
    const step = async <T,>(name: string, f: () => Promise<T>) => {
      try {
        return await f();
      } catch (err) {
        console.error(JSON.stringify({ job: name, error: String(err) }));
        return { error: String(err) };
      }
    };
    const issue = await step("issuance", () => issuance(db, chain, cfg));
    const burn = await step("burn", () => burnFees(db, chain, cfg));
    const recon = await reconcile(db, chain, cfg);
    const anchor =
      e.TREE_HEAD_KEY && e.TREE_HEAD_KEY_ID
        ? await anchorTreeHead(db, chain, {
            treeKey: { keyId: e.TREE_HEAD_KEY_ID, privateKey: await importTreeKey(e.TREE_HEAD_KEY) },
            signEveryMs: 3600_000,
            anchorEveryMs: Number(e.ANCHOR_EVERY_HOURS ?? "24") * 3600_000,
          })
        : { state: "not-configured" };
    return { payouts, issuance: issue, burn, reconciliation: { ok: recon.ok, problems: recon.problems }, anchor };
  } finally {
    await sql.end({ timeout: 5 });
  }
}

export default {
  async fetch() {
    return Response.json({ service: "maollar-signer", source: "https://github.com/mdmoto/maollar" });
  },
  async scheduled(_event: unknown, env: unknown, ctx: { waitUntil(p: Promise<unknown>): void }) {
    ctx.waitUntil(run(env as Env).then((r) => console.log(JSON.stringify({ job: "signer", ...r }))));
  },
};
