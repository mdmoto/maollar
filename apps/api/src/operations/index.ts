import { latestTreeHead, loadEvents, logSize, proveConsistency, proveInclusion } from "@maollar/core";
import {
  computeZeroProfitPrice,
  formatAmount,
  fundRateBps,
  maocoinPerUsd,
  OPERATING_BUDGET_BPS,
  parseAmount,
  tierAt,
  tierUpperBound,
} from "@maollar/shared";
import { z } from "zod/v4";
import { ApiError, defineOperation } from "../protocol/registry.js";

const usd = z.string().regex(/^\d+(\.\d{1,8})?$/).describe("USD amount as a decimal string, up to 8 decimals");
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const size = z.coerce.number().int().min(0);

async function gmv(db: import("@maollar/core").Sql) {
  const { rows } = await db.query<{ progress: string; deficit: string }>("SELECT progress, deficit FROM gmv_state WHERE id = 1");
  return { progress: String(rows[0]?.progress ?? "0"), deficit: String(rows[0]?.deficit ?? "0") };
}

export const rulesGet = defineOperation({
  id: "rules.get",
  kind: "query",
  audience: ["public"],
  summary: {
    en: "Fee rules, tier table and current Eligible GMV progress. Platform profit is always zero.",
    zh: "费用规则、档位表和当前 Eligible GMV 进度。平台利润恒为 0。",
  },
  input: z.object({ tiers: z.coerce.number().int().min(1).max(60).default(12) }),
  output: z.object({
    platformProfitBps: z.literal(0),
    operatingBudgetBps: z.number().int(),
    currentTier: z.number().int(),
    eligibleGmvUsd: usd,
    deficitUsd: usd,
    tiers: z.array(
      z.object({ tier: z.number().int(), fromUsd: usd, toUsd: usd, fundReserveBps: z.number().int(), maocoinPerUsd: z.string() }),
    ),
    maocoinToMao: z.string(),
  }),
  async handler(input, ctx) {
    const g = await gmv(ctx.db());
    return {
      platformProfitBps: 0 as const,
      operatingBudgetBps: OPERATING_BUDGET_BPS,
      currentTier: tierAt(parseAmount(g.progress)),
      eligibleGmvUsd: formatAmount(parseAmount(g.progress)),
      deficitUsd: formatAmount(parseAmount(g.deficit)),
      tiers: Array.from({ length: input.tiers }, (_, i) => i + 1).map((n) => ({
        tier: n,
        fromUsd: formatAmount(tierUpperBound(n - 1)),
        toUsd: formatAmount(tierUpperBound(n)),
        fundReserveBps: fundRateBps(n),
        maocoinPerUsd: maocoinPerUsd(n),
      })),
      maocoinToMao: "1:1 before on-chain transfer fee",
    };
  },
});

/** 展示用汇率：6 小时内用数据库里的缓存，过期了再问来源；来源出错时用旧的，没有就只给美元 */
export const fxDisplayRates = defineOperation({
  id: "fx.displayRates",
  kind: "query",
  audience: ["public"],
  summary: {
    en: "Exchange rates for showing US-dollar prices in other currencies (display only; orders are charged in US dollars).",
    zh: "展示用汇率：把美元价格折算成其他货币显示（只用于显示，订单按美元收款）。",
  },
  input: z.object({}),
  output: z.object({
    base: z.literal("USD"),
    rates: z.record(z.string(), z.string()).describe("Units of each currency per 1 USD"),
    source: z.string().nullable(),
    at: z.string().nullable().describe("When the source published these rates"),
  }),
  async handler(_input, ctx) {
    const db = ctx.db();
    const row = (
      await db.query<{ rates: unknown; source: string; rates_at: unknown; fresh: boolean }>(
        "SELECT rates, source, rates_at, fetched_at > now() - interval '6 hours' AS fresh FROM display_rates WHERE id = 'usd'",
      )
    ).rows[0];
    const shape = (r: { rates: unknown; source: string; rates_at: unknown }) => ({
      base: "USD" as const,
      rates: (typeof r.rates === "string" ? JSON.parse(r.rates) : r.rates) as Record<string, string>,
      source: r.source,
      at: r.rates_at instanceof Date ? r.rates_at.toISOString() : String(r.rates_at),
    });
    if (row?.fresh || !ctx.services.displayRates) return row ? shape(row) : { base: "USD" as const, rates: { USD: "1" }, source: null, at: null };
    try {
      const fresh = await ctx.services.displayRates();
      await db.query(
        `INSERT INTO display_rates (id, rates, source, rates_at, fetched_at) VALUES ('usd', $1, $2, $3, now())
         ON CONFLICT (id) DO UPDATE SET rates = EXCLUDED.rates, source = EXCLUDED.source, rates_at = EXCLUDED.rates_at, fetched_at = now()`,
        [JSON.stringify(fresh.rates), fresh.source, fresh.at],
      );
      return { base: "USD" as const, rates: fresh.rates as Record<string, string>, source: fresh.source, at: fresh.at };
    } catch {
      return row ? shape(row) : { base: "USD" as const, rates: { USD: "1" }, source: null, at: null };
    }
  },
});

export const pricingQuote = defineOperation({
  id: "pricing.quote",
  kind: "query",
  audience: ["public"],
  summary: {
    en: "Compute the zero-profit retail price for a cost: cost plus fees, fund reserve and operating budget, nothing else.",
    zh: "按成本计算零利润售价：成本加手续费、基金拨备和经营预算，没有其他加价。",
  },
  input: z.object({
    costUsd: usd,
    fixedFeesUsd: usd.default("0"),
    variableFeeBps: z.coerce.number().int().min(0).max(2000).describe("Payment provider percentage fee in basis points"),
    tier: z.coerce.number().int().min(1).optional().describe("Defaults to the current tier"),
  }),
  output: z.object({
    tier: z.number().int(),
    priceUsd: usd,
    costUsd: usd,
    fixedFeesUsd: usd,
    variableFeesUsd: usd,
    fundReserveUsd: usd,
    operatingBudgetUsd: usd,
    platformProfitUsd: z.literal("0.00000000"),
  }),
  async handler(input, ctx) {
    const tier = input.tier ?? tierAt(parseAmount((await gmv(ctx.db())).progress));
    return {
      tier,
      ...computeZeroProfitPrice({
        costUsd: input.costUsd,
        fixedFeesUsd: input.fixedFeesUsd,
        variableFeeBps: input.variableFeeBps,
        fundRateBps: fundRateBps(tier),
        operatingRateBps: OPERATING_BUDGET_BPS,
      }),
    };
  },
});

const treeHead = z.object({ treeSize: z.number().int(), rootHash: hash, timestamp: z.string(), keyId: z.string(), signature: z.string() });

export const logHead = defineOperation({
  id: "log.head",
  kind: "query",
  audience: ["public"],
  summary: {
    en: "Current size of the public event log and the latest signed tree head (RFC 6962 style).",
    zh: "公开事件日志的当前长度和最新签名树头（RFC 6962 规则）。",
  },
  input: z.object({}),
  output: z.object({ size: z.number().int(), signed: treeHead.nullable() }),
  async handler(_input, ctx) {
    const db = ctx.db();
    return { size: await logSize(db), signed: await latestTreeHead(db) };
  },
});

export const logEntries = defineOperation({
  id: "log.entries",
  kind: "query",
  audience: ["public"],
  summary: {
    en: "Public log entries from a sequence number. Personal data appears only as a salted commitment.",
    zh: "从指定序号起的公开日志条目。个人数据只以加盐承诺值出现。",
  },
  input: z.object({ from: size.default(0), limit: z.coerce.number().int().min(1).max(100).default(50) }),
  output: z.object({
    entries: z.array(
      z.object({
        seq: z.number().int(),
        type: z.string(),
        streamType: z.string(),
        streamId: z.string(),
        streamVersion: z.number().int(),
        schemaVersion: z.number().int(),
        public: z.record(z.string(), z.unknown()),
        privateCommitment: hash.nullable(),
        actor: z.object({ kind: z.string(), id: z.string(), mandateId: z.string().optional() }),
        causationId: z.string().nullable(),
        correlationId: z.string().nullable(),
        occurredAt: z.string(),
        leafHash: hash,
      }),
    ),
  }),
  async handler(input, ctx) {
    return { entries: await loadEvents(ctx.db(), input.from, input.limit) };
  },
});

async function checkSize(ctx: { db(): import("@maollar/core").Sql }, n: number) {
  const current = await logSize(ctx.db());
  if (n > current) throw new ApiError(400, "INVALID_INPUT", `tree size ${n} exceeds log size ${current}`);
}

export const logInclusionProof = defineOperation({
  id: "log.inclusionProof",
  kind: "query",
  audience: ["public"],
  summary: {
    en: "Merkle audit path proving that entry seq is included in the tree of the given size.",
    zh: "证明第 seq 条记录包含在指定大小的树中的 Merkle 审计路径。",
  },
  input: z.object({ seq: size, treeSize: z.coerce.number().int().min(1) }),
  output: z.object({ seq: z.number().int(), treeSize: z.number().int(), leafHash: hash, rootHash: hash, proof: z.array(hash) }),
  async handler(input, ctx) {
    await checkSize(ctx, input.treeSize);
    if (input.seq >= input.treeSize) throw new ApiError(400, "INVALID_INPUT", "seq must be smaller than treeSize");
    return proveInclusion(ctx.db(), input.seq, input.treeSize);
  },
});

export const logConsistencyProof = defineOperation({
  id: "log.consistencyProof",
  kind: "query",
  audience: ["public"],
  summary: {
    en: "Proof that the tree of oldSize is a prefix of the tree of newSize, i.e. history was never rewritten.",
    zh: "证明旧树是新树的前缀，即历史从未被改写。",
  },
  input: z.object({ oldSize: z.coerce.number().int().min(1), newSize: z.coerce.number().int().min(1) }),
  output: z.object({ oldSize: z.number().int(), newSize: z.number().int(), oldRoot: hash, newRoot: hash, proof: z.array(hash) }),
  async handler(input, ctx) {
    if (input.oldSize > input.newSize) throw new ApiError(400, "INVALID_INPUT", "oldSize must not exceed newSize");
    await checkSize(ctx, input.newSize);
    return proveConsistency(ctx.db(), input.oldSize, input.newSize);
  },
});

import { ADMIN_OPERATIONS } from "./admin.js";
import { COMMERCE_OPERATIONS } from "./commerce.js";
import { EXCHANGE_OPERATIONS } from "./exchange.js";
import { FILE_OPERATIONS } from "./files.js";
import { IDENTITY_OPERATIONS } from "./identity.js";
import { INTAKE_OPERATIONS } from "./intake.js";
import { MARKETPLACE_OPERATIONS, SUPPLIER_VIEW_OPERATIONS } from "./marketplace.js";
import { WALLET_OPERATIONS } from "./wallet.js";

export const OPERATIONS = [
  rulesGet,
  pricingQuote,
  fxDisplayRates,
  logHead,
  logEntries,
  logInclusionProof,
  logConsistencyProof,
  ...IDENTITY_OPERATIONS,
  ...FILE_OPERATIONS,
  ...INTAKE_OPERATIONS,
  ...MARKETPLACE_OPERATIONS,
  ...SUPPLIER_VIEW_OPERATIONS,
  ...COMMERCE_OPERATIONS,
  ...WALLET_OPERATIONS,
  ...ADMIN_OPERATIONS,
  ...EXCHANGE_OPERATIONS,
] as const;
