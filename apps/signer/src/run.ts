import { acct, readBalance, type Db } from "@maollar/core";
import { domainKernel, exchangeCommands, exchangePaused, type ExchangeLimits } from "@maollar/domain";
import { formatAmount, isSolanaAddress, MAO_PER_TIER, parseAmount } from "@maollar/shared";
import { GENESIS, MAO_DECIMALS, type PayoutChain } from "./chain.js";

/**
 * 兑换签名服务（docs/06 §13.5）。与商城接口分开部署，只有它持有热钱包私钥。
 * 1. 只处理账本里已预留、尚未了结的兑换申请，地址和数量取自申请事件本身（不信任视图）。
 * 2. 交易签名在广播前写入发送记录；重试前先查链上状态，过期且确认没上链才重发，同一笔不会发两次。
 * 3. 单笔和 24 小时上限在这里再检查一次；对账不平、发现未授权的转出时自动暂停全部兑换。
 */

const ex = exchangeCommands(domainKernel);
const MAX_ATTEMPTS = 3;
const FACTOR = 10n ** 8n;

export type SignerConfig = { limits: ExchangeLimits; genesisAllowance: bigint };

/** 只允许连 Devnet 或本地链；连到主网直接拒绝（主网需负责人单独确认，AGENTS.md 第 7 条） */
export async function assertNotMainnet(chain: PayoutChain) {
  const g = await chain.genesisHash();
  if (g === GENESIS.mainnet) throw new Error("refusing to run against Solana mainnet");
  if (chain.network === "devnet" && g !== GENESIS.devnet) throw new Error(`RPC is not devnet (genesis ${g})`);
}

type Request = { exchangeId: string; buyerRef: string; amount: bigint; address: string };

/** 从事件日志和账本读取待处理的申请：申请事件在、预留的转账在且未了结 */
async function openRequests(db: Db): Promise<Request[]> {
  const { rows } = await db.query<{ public: unknown; payload: unknown }>(
    `SELECT e.public, p.payload FROM events e
       JOIN event_private p ON p.seq = e.seq
       JOIN ledger_transfers t ON t.ref = e.stream_id AND t.code = 'exchange' AND t.kind = 'pending'
      WHERE e.type = 'MaocoinExchangeRequested'
        AND NOT EXISTS (SELECT 1 FROM ledger_transfers r WHERE r.pending_id = t.id)
      ORDER BY e.seq LIMIT 20`,
  );
  const obj = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v) as Record<string, string>;
  return rows.map((r) => {
    const pub = obj(r.public);
    return { exchangeId: pub.exchangeId!, buyerRef: pub.buyerRef!, amount: parseAmount(pub.amount!), address: obj(r.payload).address! };
  });
}

async function attempts(db: Db, exchangeId: string) {
  const { rows } = await db.query<{ attempt: number; signature: string; last_valid_block_height: string }>(
    "SELECT attempt, signature, last_valid_block_height::text FROM payout_attempts WHERE exchange_id = $1 ORDER BY attempt",
    [exchangeId],
  );
  return rows.map((r) => ({ attempt: r.attempt, signature: r.signature, lastValid: BigInt(r.last_valid_block_height) }));
}

async function sentSince(db: Db, since: Date) {
  const { rows } = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(amount), 0)::text AS total FROM (
        SELECT DISTINCT ON (exchange_id) exchange_id, amount FROM payout_attempts WHERE created_at > $1 ORDER BY exchange_id, attempt DESC) x`,
    [since.toISOString()],
  );
  return parseAmount(rows[0]!.total);
}

const pause = (db: Db, reason: string) => ex.pause(db, { kind: "system", id: "signer" }, reason);

export type ProcessResult = { sent: string[]; settled: string[]; failed: string[]; waiting: string[]; paused?: string };

export async function processPayouts(db: Db, chain: PayoutChain, cfg: SignerConfig, now = new Date()): Promise<ProcessResult> {
  const out: ProcessResult = { sent: [], settled: [], failed: [], waiting: [] };
  if ((await exchangePaused(db)).paused) return { ...out, paused: "exchange is paused" };
  for (const r of await openRequests(db)) {
    const tries = await attempts(db, r.exchangeId);
    const last = tries.at(-1);
    if (last) {
      const st = await chain.status(last.signature);
      if (st.state === "confirmed") {
        await ex.settle(db, r.exchangeId, last.signature);
        out.settled.push(r.exchangeId);
        continue;
      }
      if (st.state === "failed") {
        // 交易执行失败：链上没有任何转移，退回预留
        await ex.fail(db, r.exchangeId, `transaction failed: ${st.error}`);
        out.failed.push(r.exchangeId);
        continue;
      }
      if ((await chain.blockHeight()) <= last.lastValid) {
        out.waiting.push(r.exchangeId);
        continue;
      }
      // 已过期且查不到：这笔交易再也不会上链，可以安全重发
      if (tries.length >= MAX_ATTEMPTS) {
        await ex.fail(db, r.exchangeId, `not confirmed after ${MAX_ATTEMPTS} attempts`);
        out.failed.push(r.exchangeId);
        continue;
      }
    }
    // 签名服务自己的检查（与商城接口的检查互相独立）
    if (!isSolanaAddress(r.address)) {
      await ex.fail(db, r.exchangeId, "invalid payout address");
      out.failed.push(r.exchangeId);
      continue;
    }
    if (r.amount > parseAmount(cfg.limits.perTx)) {
      await pause(db, `exchange ${r.exchangeId} exceeds the per-exchange limit`);
      return { ...out, paused: "per-exchange limit" };
    }
    if (!last && (await sentSince(db, new Date(now.getTime() - 86400_000))) + r.amount > parseAmount(cfg.limits.platformDay)) {
      await pause(db, "the platform's 24-hour limit was reached");
      return { ...out, paused: "platform 24-hour limit" };
    }
    const p = await chain.prepareTransfer({ to: r.address, amount: r.amount, memo: `maomall:${r.exchangeId}` });
    await db.query(
      "INSERT INTO payout_attempts (exchange_id, attempt, signature, last_valid_block_height, address, amount, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [r.exchangeId, (last?.attempt ?? 0) + 1, p.signature, String(p.lastValidBlockHeight), r.address, formatAmount(r.amount), now.toISOString()],
    );
    try {
      await chain.send(p.wire);
    } catch (e) {
      // 广播失败不等于没上链：下次运行先查状态再决定
      console.warn(JSON.stringify({ job: "payout", exchangeId: r.exchangeId, sendError: String(e) }));
    }
    out.sent.push(r.exchangeId);
  }
  return out;
}

/**
 * 对账：链上热钱包的每一笔转出都必须对应一条发送记录；链上总量不得超过账本已发行的档位（加创世额度）；
 * 已确认发出的总量必须等于账本里已兑换的总量。任何一项不符都暂停兑换并公开快照。
 */
export async function reconcile(db: Db, chain: PayoutChain, cfg: SignerConfig, now = new Date()) {
  const problems: string[] = [];
  const b = await chain.balances();
  if (b.decimals !== MAO_DECIMALS) problems.push(`mint decimals ${b.decimals}, expected ${MAO_DECIMALS}`);

  const { rows: known } = await db.query<{ signature: string }>("SELECT signature FROM payout_attempts");
  const ours = new Set(known.map((k) => k.signature));
  const unknownOut = (await chain.recentMovements(100)).filter((m) => m.delta < 0n && !ours.has(m.signature));
  for (const m of unknownOut) problems.push(`unrecognised transfer out of the hot wallet: ${m.signature}`);

  const { rows: tiers } = await db.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM ledger_balances WHERE account LIKE 'MAOCOIN:issuance:tier:%'");
  const issued = BigInt(tiers[0]!.n) * MAO_PER_TIER * FACTOR;
  if (b.mintSupply > issued + cfg.genesisAllowance) {
    problems.push(`on-chain supply ${formatAmount(b.mintSupply)} exceeds issued tiers ${formatAmount(issued)} plus genesis ${formatAmount(cfg.genesisAllowance)}`);
  }

  const ledgerOnchain = (await readBalance(db, acct.onchain)).creditsPosted;
  // 账本里每一笔已完成的兑换，都必须对应签名服务自己发出的那笔交易，数量一致
  const { rows: settled } = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(a.amount), 0)::text AS total FROM exchanges_view x
       JOIN payout_attempts a ON a.signature = x.tx_signature AND a.exchange_id = x.exchange_id AND a.amount = x.amount
      WHERE x.status = 'settled'`,
  );
  const sentTotal = parseAmount(settled[0]!.total);
  if (sentTotal !== ledgerOnchain) problems.push(`ledger exchanged ${formatAmount(ledgerOnchain)} but matching transfers total ${formatAmount(sentTotal)}`);

  const ok = problems.length === 0;
  await db.query(
    `INSERT INTO chain_snapshots (id, at, network, mint, mint_supply, reserve_balance, hot_balance, ledger_onchain, ok, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
    [
      `snap_${now.getTime()}_${Math.random().toString(36).slice(2, 8)}`,
      now.toISOString(),
      chain.network,
      chain.mint,
      formatAmount(b.mintSupply),
      formatAmount(b.reserve),
      formatAmount(b.hot),
      formatAmount(ledgerOnchain),
      ok,
      JSON.stringify({ problems, issuedTiers: Number(tiers[0]!.n), hotOwner: chain.hotOwner }),
    ],
  );
  if (!ok) await pause(db, `reconciliation: ${problems[0]!.slice(0, 160)}`);
  return { ok, problems, balances: { mintSupply: formatAmount(b.mintSupply), reserve: formatAmount(b.reserve), hot: formatAmount(b.hot) } };
}
