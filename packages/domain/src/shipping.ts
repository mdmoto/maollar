import type { Actor, Db, Projector, Sql } from "@maollar/core";
import { convertToUsd, formatAmount, parseAmount, type Amount } from "@maollar/shared";
import { z } from "zod";
import { decimal, defaultProvenance, DomainError, eventInput, id, provenanceLevel, requireSupplier, type CommandOptions } from "./common.js";
import type { DomainKernel } from "./kernel.js";
import { PRICING, type Fact } from "./product.js";
import { getSupplier, SUPPLIER_STREAM } from "./supplier.js";
import { loadStream } from "./common.js";

/**
 * 运费：商家直接发货给买家，按目的地和重量报运费成本（首重 + 续重）。
 * 买家支付的运费 = 成本按当天汇率折美元，再加上这部分对应的支付手续费；平台不加价，
 * 运费不计入 Eligible GMV，不拨基金和经营预算（负责人 2026-12-03 同意此做法）。
 */

/** 首批市场（负责人确定：美国第一，泰国，沙特） */
export const MARKETS = ["US", "TH", "SA"] as const;
export type Market = (typeof MARKETS)[number];

export const shippingRule = z
  .object({
    currency: z.enum(["CNY", "USD"]),
    firstWeightKg: decimal,
    firstPrice: decimal,
    /** 续重单位（kg），例如 0.5 */
    stepWeightKg: decimal,
    stepPrice: decimal,
    handlingDays: z.number().int().min(0).max(60),
    transitDaysMin: z.number().int().min(1).max(90),
    transitDaysMax: z.number().int().min(1).max(120),
    carrier: z.string().max(100).optional(),
  })
  .strict();
export type ShippingRule = z.infer<typeof shippingRule>;

export const shippingEvents = {
  SupplierShippingDeclared: z
    .object({ supplierId: id, market: z.enum(MARKETS), rule: shippingRule, provenance: provenanceLevel })
    .strict(),
  SupplierShippingRemoved: z.object({ supplierId: id, market: z.enum(MARKETS) }).strict(),
};

const ceilDiv = (a: Amount, b: Amount) => (a + b - 1n) / b;

/** 按规则计算某重量的运费成本（原币） */
export function shippingCost(rule: ShippingRule, weightKg: string): string {
  const w = parseAmount(weightKg);
  const first = parseAmount(rule.firstWeightKg);
  const step = parseAmount(rule.stepWeightKg);
  if (w <= 0n) throw new DomainError("INCOMPLETE", "weight must be positive");
  if (step <= 0n) throw new DomainError("INCOMPLETE", "step weight must be positive");
  let cost = parseAmount(rule.firstPrice);
  if (w > first) cost += ceilDiv(w - first, step) * parseAmount(rule.stepPrice);
  return formatAmount(cost);
}

/** 运费美元价 = 成本 / (1 − 支付手续费率)，向上取整到分 */
export function shippingPriceUsd(costUsd: string): string {
  const cost = parseAmount(costUsd);
  const keep = 10000n - BigInt(PRICING.variableFeeBps);
  const raw = ceilDiv(cost * 10000n, keep);
  const cent = 1_000_000n; // 0.01 USD = 10^6 最小单位
  return formatAmount(ceilDiv(raw, cent) * cent);
}

/** 从规格事实读运输重量（kg） */
export function packageWeightKg(facts: readonly Fact[]): string | null {
  const f = facts.find((x) => x.key === "x:packageWeight");
  if (!f || typeof f.value !== "string") return null;
  const v = parseAmount(f.value);
  if (f.unit === "KGM") return formatAmount(v);
  if (f.unit === "GRM") return formatAmount(v / 1000n);
  return null;
}

export async function shippingRuleFor(db: Sql, supplierId: string, market: string): Promise<ShippingRule | null> {
  const { rows } = await db.query<{ rule: unknown }>("SELECT rule FROM shipping_view WHERE supplier_id = $1 AND market = $2", [supplierId, market]);
  const r = rows[0];
  return r ? (shippingRule.parse(typeof r.rule === "string" ? JSON.parse(r.rule) : r.rule) as ShippingRule) : null;
}

export function quoteShipping(rule: ShippingRule, weightKg: string, rate: { usdRate: string }) {
  const cost = shippingCost(rule, weightKg);
  const costUsd = rule.currency === "USD" ? cost : convertToUsd(cost, rate.usdRate);
  return {
    currency: rule.currency,
    cost,
    costUsd,
    priceUsd: shippingPriceUsd(costUsd),
    etaDays: { min: rule.handlingDays + rule.transitDaysMin, max: rule.handlingDays + rule.transitDaysMax },
  };
}

export function shippingCommands(kernel: DomainKernel) {
  async function supplierVersion(db: Db, actor: Actor, supplierId: string) {
    requireSupplier(actor, supplierId);
    const s = await getSupplier(db, supplierId);
    if (s.status === "invited") throw new DomainError("INVALID_STATE", "supplier has not joined yet");
    return (await loadStream(db, SUPPLIER_STREAM, supplierId)).length;
  }
  return {
    async declare(db: Db, actor: Actor, input: { supplierId: string; market: Market; rule: ShippingRule }, opts: CommandOptions = {}) {
      const rule = shippingRule.parse(input.rule);
      if (rule.transitDaysMax < rule.transitDaysMin) throw new DomainError("INCOMPLETE", "transitDaysMax must be ≥ transitDaysMin");
      const version = await supplierVersion(db, actor, input.supplierId);
      const r = await kernel.commit(
        db,
        eventInput(actor, SUPPLIER_STREAM, input.supplierId, version, "SupplierShippingDeclared", {
          supplierId: input.supplierId,
          market: input.market,
          rule,
          provenance: defaultProvenance(actor),
        }, opts),
      );
      return { seq: r.event.seq };
    },
    async remove(db: Db, actor: Actor, input: { supplierId: string; market: Market }, opts: CommandOptions = {}) {
      const version = await supplierVersion(db, actor, input.supplierId);
      const r = await kernel.commit(db, eventInput(actor, SUPPLIER_STREAM, input.supplierId, version, "SupplierShippingRemoved", input, opts));
      return { seq: r.event.seq };
    },
  };
}

export const shippingProjectors: Record<string, Projector> = {
  async SupplierShippingDeclared(tx, e) {
    const p = e.public as Record<string, unknown>;
    await tx.query(
      `INSERT INTO shipping_view (supplier_id, market, rule, updated_seq) VALUES ($1, $2, $3::jsonb, $4)
       ON CONFLICT (supplier_id, market) DO UPDATE SET rule = EXCLUDED.rule, updated_seq = EXCLUDED.updated_seq`,
      [p.supplierId, p.market, JSON.stringify(p.rule), e.seq],
    );
    await tx.query("UPDATE suppliers_view SET version = $2, updated_seq = $3 WHERE id = $1", [p.supplierId, e.streamVersion, e.seq]);
  },
  async SupplierShippingRemoved(tx, e) {
    await tx.query("DELETE FROM shipping_view WHERE supplier_id = $1 AND market = $2", [e.public.supplierId, e.public.market]);
    await tx.query("UPDATE suppliers_view SET version = $2, updated_seq = $3 WHERE id = $1", [e.public.supplierId, e.streamVersion, e.seq]);
  },
};
