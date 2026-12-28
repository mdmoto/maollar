import { acct, latestTreeHead, readBalance, type Db } from "@maollar/core";
import { domainKernel, exchangeCommands, exchangePaused, listBurns, recordBurn, type ExchangeLimits } from "@maollar/domain";
import { formatAmount, isSolanaAddress, parseAmount } from "@maollar/shared";
import { GENESIS, MAO_DECIMALS, TIER_UNITS, type PayoutChain, type Prepared, type TxStatus } from "./chain.js";
import { programErrorName, tierThresholdCents } from "./program.js";

/**
 * 兑换签名服务（docs/06 §13.5）。与商城接口分开部署，只有它持有兑换签名人和上报人的私钥。
 * 发放走链上程序 programs/maollar-protocol：
 * 1. 只处理账本里已预留、尚未了结的兑换申请，地址和数量取自申请事件本身（不信任视图）。
 * 2. 每笔兑换带链上序号，交易签名在广播前写入发送记录。同一序号在链上只能成功一次，
 *    一笔申请只用一个序号签名；过期且确认没上链才用同一序号重发，所以不会发两次。
 *    序号必须按顺序消耗，所以一次只有一笔在途：前一笔没有结果就不发下一笔。
 * 3. 单笔和 24 小时上限在这里再检查一次（链上程序另有自己的上限）；对账不平时自动暂停全部兑换。
 * 4. 发行和销毁：账本进入新档位时上报销售额和树头，等待期过后确认、铸币；定期销毁扣留的转账费并记进公开账本。
 */

const ex = exchangeCommands(domainKernel);
const MAX_ATTEMPTS = 3;
const FACTOR = 10n ** 8n;

export type SignerConfig = {
  limits: ExchangeLimits;
  /** 发出后在本次运行里等待确认的时间（毫秒），默认 30 秒；测试用 0 */
  confirmWaitMs?: number;
  /** 多久销毁一次扣留的转账费（毫秒），默认 24 小时 */
  burnEveryMs?: number;
};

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

type Attempt = { attempt: number; signature: string; lastValid: bigint; seq: bigint | null; amount: bigint };

async function attempts(db: Db, exchangeId: string): Promise<Attempt[]> {
  const { rows } = await db.query<{ attempt: number; signature: string; last_valid_block_height: string; seq: string | null; amount: string }>(
    "SELECT attempt, signature, last_valid_block_height::text, seq::text, amount::text FROM payout_attempts WHERE exchange_id = $1 ORDER BY attempt",
    [exchangeId],
  );
  return rows.map((r) => ({
    attempt: r.attempt,
    signature: r.signature,
    lastValid: BigInt(r.last_valid_block_height),
    seq: r.seq === null ? null : BigInt(r.seq),
    amount: parseAmount(r.amount),
  }));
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 广播后在本次运行里等结果；等不到返回 unknown，下次运行再查 */
async function sendAndWait(chain: PayoutChain, p: Prepared, waitMs: number, job: string): Promise<TxStatus> {
  try {
    await chain.send(p.wire);
  } catch (e) {
    // 广播失败不等于没上链：查状态再决定
    console.warn(JSON.stringify({ job, signature: p.signature, sendError: String(e) }));
  }
  const deadline = Date.now() + waitMs;
  for (;;) {
    const s = await chain.status(p.signature);
    if (s.state !== "unknown" || Date.now() >= deadline) return s;
    await sleep(Math.min(2000, Math.max(0, deadline - Date.now())));
  }
}

/** 链上上限或暂停导致的失败：退回这笔申请并暂停全部兑换，等负责人核对两边的上限 */
const LIMIT_ERRORS = new Set(["ExchangePaused", "ExchangeOverTxLimit", "ExchangeOverWindowLimit"]);

export type ProcessResult = { sent: string[]; settled: string[]; failed: string[]; waiting: string[]; paused?: string };

export async function processPayouts(db: Db, chain: PayoutChain, cfg: SignerConfig, now = new Date()): Promise<ProcessResult> {
  const out: ProcessResult = { sent: [], settled: [], failed: [], waiting: [] };
  if ((await exchangePaused(db)).paused) return { ...out, paused: "exchange is paused" };
  const st = await chain.protocol();
  if (st.exchangePaused) {
    await pause(db, "exchange is paused in the on-chain program");
    return { ...out, paused: "paused on chain" };
  }
  let nextSeq = st.nextExchangeSeq;
  const waitMs = cfg.confirmWaitMs ?? 30_000;

  for (const r of await openRequests(db)) {
    const tries = await attempts(db, r.exchangeId);
    const last = tries.at(-1);
    if (last) {
      const s = await chain.status(last.signature);
      if (s.state === "confirmed") {
        await ex.settle(db, r.exchangeId, last.signature);
        out.settled.push(r.exchangeId);
        continue;
      }
      if (s.state === "failed") {
        // 交易执行失败：链上没有任何转移（序号也没有被消耗）
        const name = programErrorName(s.error);
        if (name && LIMIT_ERRORS.has(name)) {
          await ex.fail(db, r.exchangeId, `on-chain ${name}`);
          await pause(db, `on-chain ${name} for ${r.exchangeId}; check the program's limits`);
          out.failed.push(r.exchangeId);
          return { ...out, paused: `on-chain ${name}` };
        }
        if (name !== "ExchangeSequenceMismatch" || tries.length >= MAX_ATTEMPTS) {
          await ex.fail(db, r.exchangeId, `transaction failed: ${s.error}`);
          out.failed.push(r.exchangeId);
          continue;
        }
        // 序号过时（不应发生）：用最新序号重发
      } else {
        if ((await chain.blockHeight()) <= last.lastValid) {
          // 还可能上链：序号要按顺序消耗，后面的申请先等着
          out.waiting.push(r.exchangeId);
          break;
        }
        // 已过期且查不到。程序保证同一序号只成功一次：链上序号没有越过它，说明这笔没上链，可以用同一序号重发
        if (last.seq !== null && nextSeq > last.seq) {
          await pause(db, `sequence ${last.seq} was used on chain but ${last.signature} cannot be found`);
          return { ...out, paused: "sequence used by an unknown transaction" };
        }
        if (tries.length >= MAX_ATTEMPTS) {
          await ex.fail(db, r.exchangeId, `not confirmed after ${MAX_ATTEMPTS} attempts`);
          out.failed.push(r.exchangeId);
          continue;
        }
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
    const p = await chain.prepareExchange({ seq: nextSeq, to: r.address, amount: r.amount, ref: r.exchangeId });
    await db.query(
      "INSERT INTO payout_attempts (exchange_id, attempt, signature, last_valid_block_height, address, amount, created_at, seq) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [r.exchangeId, (last?.attempt ?? 0) + 1, p.signature, String(p.lastValidBlockHeight), r.address, formatAmount(r.amount), now.toISOString(), String(nextSeq)],
    );
    out.sent.push(r.exchangeId);
    const s = await sendAndWait(chain, p, waitMs, "payout");
    if (s.state !== "confirmed") {
      if (s.state === "unknown") out.waiting.push(r.exchangeId);
      break; // 结果在下次运行处理
    }
    await ex.settle(db, r.exchangeId, p.signature);
    out.settled.push(r.exchangeId);
    nextSeq += 1n;
  }
  return out;
}

async function ledgerTiers(db: Db) {
  const { rows } = await db.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM ledger_balances WHERE account LIKE 'MAOCOIN:issuance:tier:%'");
  return BigInt(rows[0]!.n);
}

/**
 * 发行：链上档位落后于账本时，依次（每次运行最多各做一步）：
 * 1. 待确认的上报过了等待期 → 确认；
 * 2. 已确认的销售额够下一档 → 铸币（每档 1 亿，进发放金库）；
 * 3. 没有待确认的上报、账本累计销售额够下一档 → 上报销售额（美分，向下取整）和最新的签名树头。
 * 确认和铸币任何人都能触发，重复触发会被程序拒绝，所以这里不需要发送记录。
 */
export async function issuance(db: Db, chain: PayoutChain, cfg: SignerConfig) {
  const waitMs = cfg.confirmWaitMs ?? 30_000;
  const target = await ledgerTiers(db);
  let st = await chain.protocol();
  const done: string[] = [];
  if (st.hasPendingReport && (await chain.unixTime()) >= st.pendingReportedAt + st.reportDelaySecs) {
    const s = await sendAndWait(chain, await chain.prepareConfirmReport(), waitMs, "confirm-report");
    done.push(`confirm:${s.state}`);
    st = await chain.protocol();
  }
  while (st.tiersMinted < target && st.confirmedSalesCents >= tierThresholdCents(st.tiersMinted + 1n)) {
    const index = st.tiersMinted + 1n;
    const s = await sendAndWait(chain, await chain.prepareMintTier(index), waitMs, "mint-tier");
    done.push(`mint:${index}:${s.state}`);
    if (s.state !== "confirmed") break;
    st = await chain.protocol();
  }
  if (st.tiersMinted < target && !st.hasPendingReport && chain.reporter) {
    const { rows } = await db.query<{ progress: string }>("SELECT progress::text AS progress FROM gmv_state WHERE id = 1");
    const cents = (parseAmount(rows[0]?.progress ?? "0") * 100n) / FACTOR;
    const head = await latestTreeHead(db);
    if (cents >= tierThresholdCents(st.tiersMinted + 1n) && head && BigInt(head.treeSize) > st.confirmedLogSize) {
      const s = await sendAndWait(chain, await chain.prepareReport({ salesCents: cents, logSize: BigInt(head.treeSize), logRootHex: head.rootHash }), waitMs, "report-sales");
      done.push(`report:${cents}:${s.state}`);
    }
  }
  return { ledgerTiers: Number(target), chainTiers: Number(st.tiersMinted), done };
}

const network = (chain: PayoutChain) => (chain.network === "devnet" ? "devnet" : "localnet");

/**
 * 销毁扣留的 0.5% 转账费：先补记别人触发的销毁（程序允许任何人触发），
 * 到了间隔就把有扣留的账户交给程序归集、销毁，确认后把数量和交易签名记进公开账本。
 */
export async function burnFees(db: Db, chain: PayoutChain, cfg: SignerConfig, now = new Date()) {
  const net = network(chain);
  const [last] = await listBurns(db, 1, net);
  const recorded = last ? parseAmount(last.totalBurned) : 0n;
  let st = await chain.protocol();
  if (st.totalBurned > recorded) {
    await recordBurn(db, domainKernel, { network: net, amount: formatAmount(st.totalBurned - recorded), totalBurned: formatAmount(st.totalBurned), txSignature: "external" });
    return { state: "recorded-external" as const, totalBurned: formatAmount(st.totalBurned) };
  }
  if (last && now.getTime() - Date.parse(last.at) < (cfg.burnEveryMs ?? 86_400_000)) return { state: "waiting" as const };
  const sources = await chain.withheldAccounts(20);
  if (sources.length === 0) return { state: "nothing-to-burn" as const };
  const p = await chain.prepareBurn(sources);
  const s = await sendAndWait(chain, p, cfg.confirmWaitMs ?? 30_000, "burn");
  if (s.state !== "confirmed") return { state: s.state === "failed" ? ("failed" as const) : ("pending" as const), signature: p.signature };
  st = await chain.protocol();
  const amount = st.totalBurned - recorded;
  await recordBurn(db, domainKernel, { network: net, amount: formatAmount(amount), totalBurned: formatAmount(st.totalBurned), txSignature: p.signature });
  return { state: "burned" as const, amount: formatAmount(amount), signature: p.signature };
}

/**
 * 对账：
 * - 链上程序已铸的档位不得超过账本的档位，总量不得超过（创世 + 账本档位）× 1 亿；
 * - 账本里每一笔已完成的兑换，都必须对应签名服务自己发出的那笔交易，数量一致；
 * - 链上程序累计转出的数量必须等于账本里经程序完成的兑换总量（允许一笔已上链、还没记账的在途兑换）。
 * 任何一项不符都暂停兑换并公开快照。发放金库只能经程序的 exchange 转出，所以不再需要逐笔检查未知转出。
 */
export async function reconcile(db: Db, chain: PayoutChain, cfg: SignerConfig, now = new Date()) {
  void cfg;
  const problems: string[] = [];
  const b = await chain.balances();
  const st = await chain.protocol();
  if (b.decimals !== MAO_DECIMALS) problems.push(`mint decimals ${b.decimals}, expected ${MAO_DECIMALS}`);

  const tiers = await ledgerTiers(db);
  if (st.tiersMinted > tiers) problems.push(`program minted ${st.tiersMinted} tiers but the ledger has ${tiers}`);
  const cap = (1n + tiers) * TIER_UNITS;
  if (b.mintSupply > cap) problems.push(`on-chain supply ${formatAmount(b.mintSupply)} exceeds genesis plus issued tiers ${formatAmount(cap)}`);

  const ledgerOnchain = (await readBalance(db, acct.onchain)).creditsPosted;
  const { rows: settled } = await db.query<{ total: string; viaProgram: string }>(
    `SELECT COALESCE(SUM(a.amount), 0)::text AS total, COALESCE(SUM(a.amount) FILTER (WHERE a.seq IS NOT NULL), 0)::text AS "viaProgram"
       FROM exchanges_view x
       JOIN payout_attempts a ON a.signature = x.tx_signature AND a.exchange_id = x.exchange_id AND a.amount = x.amount
      WHERE x.status = 'settled'`,
  );
  const sentTotal = parseAmount(settled[0]!.total);
  if (sentTotal !== ledgerOnchain) problems.push(`ledger exchanged ${formatAmount(ledgerOnchain)} but matching transfers total ${formatAmount(sentTotal)}`);

  const viaProgram = parseAmount(settled[0]!.viaProgram);
  const diff = st.totalExchanged - viaProgram;
  if (diff !== 0n) {
    // 在途：最近一次发出的、序号正是链上最后一个序号的那笔，金额正好等于差额
    const { rows: inflight } = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM payout_attempts a
        WHERE a.seq = $1 AND a.amount = $2
          AND NOT EXISTS (SELECT 1 FROM exchanges_view x WHERE x.exchange_id = a.exchange_id AND x.status <> 'requested')`,
      [String(st.nextExchangeSeq - 1n), formatAmount(diff)],
    );
    if (diff < 0n || inflight[0]!.n === "0") problems.push(`program exchanged ${formatAmount(st.totalExchanged)} but the ledger settled ${formatAmount(viaProgram)} through it`);
  }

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
      formatAmount(b.distribution),
      formatAmount(b.feeVault),
      formatAmount(ledgerOnchain),
      ok,
      JSON.stringify({
        problems,
        issuedTiers: Number(tiers),
        program: {
          programId: chain.programId,
          exchanger: chain.exchanger,
          tiersMinted: Number(st.tiersMinted),
          nextExchangeSeq: Number(st.nextExchangeSeq),
          totalExchanged: formatAmount(st.totalExchanged),
          totalBurned: formatAmount(st.totalBurned),
          confirmedSalesUsd: (Number(st.confirmedSalesCents) / 100).toFixed(2),
          pendingReport: st.hasPendingReport,
          paused: st.exchangePaused,
        },
      }),
    ],
  );
  if (!ok) await pause(db, `reconciliation: ${problems[0]!.slice(0, 160)}`);
  return { ok, problems, balances: { mintSupply: formatAmount(b.mintSupply), distribution: formatAmount(b.distribution), feeVault: formatAmount(b.feeVault) } };
}
