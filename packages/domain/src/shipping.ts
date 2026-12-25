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
    /** 体积重除数（厘米³/千克，常见 6000 或 8000）。填了就按 max(实重, 长×宽×高÷除数) 计费；不填只按实重 */
    volumetricDivisor: z.number().int().min(1000).max(20000).optional(),
  })
  .strict();
export type ShippingRule = z.infer<typeof shippingRule>;

/** 平台统一物流（负责人 2026-12-03：商家可选自己的运费模板或平台的 4PX）：运费按物流商实时报价 */
export const platformRule = z
  .object({
    mode: z.literal("platform"),
    carrier: z.enum(["4px"]),
    handlingDays: z.number().int().min(0).max(60),
  })
  .strict();
export type PlatformRule = z.infer<typeof platformRule>;
export type AnyShippingRule = ShippingRule | PlatformRule;
export const anyShippingRule = z.union([platformRule, shippingRule]);
export const isPlatform = (r: AnyShippingRule): r is PlatformRule => (r as PlatformRule).mode === "platform";

/** 平台物流的时效暂按市场给默认值（待用 4PX 线路数据替换，docs/07） */
/**
 * 物流商报价里线路自己的时效（4PX 的 estimated_time，例如 "8-20" 或 "10"，单位天）。
 * 读不出来时返回 null，改用下面的默认值（docs/07 B25）
 */
export function routeTransitDays(info: Record<string, string | number> | undefined): { min: number; max: number } | null {
  const raw = info?.estimated_time;
  const m = typeof raw === "string" ? /^\s*(\d{1,3})\s*(?:[-~–]\s*(\d{1,3}))?\s*$/.exec(raw) : null;
  if (!m) return null;
  const min = Number(m[1]);
  const max = Number(m[2] ?? m[1]);
  return min >= 1 && max >= min && max <= 120 ? { min, max } : null;
}

/** 线路没给时效时的默认值 */
export const PLATFORM_TRANSIT_DAYS: Record<Market, { min: number; max: number }> = {
  US: { min: 7, max: 15 },
  TH: { min: 5, max: 10 },
  SA: { min: 8, max: 15 },
};

/** 估算运费用的代表性目的地（产品页上的大致报价） */
export const REFERENCE_DESTINATIONS: Record<Market, { postalCode: string; city: string }> = {
  US: { postalCode: "90001", city: "Los Angeles" },
  TH: { postalCode: "10110", city: "Bangkok" },
  SA: { postalCode: "11564", city: "Riyadh" },
};

/** 包裹尺寸（厘米） */
export type ParcelDims = { length: number; width: number; height: number };

/** 物流商报价接口（平台统一物流用）：返回各条线路的总运费 */
export type CarrierQuoter = (req: {
  carrier: "4px";
  country: Market;
  postalCode?: string | undefined;
  city?: string | undefined;
  state?: string | undefined;
  weightKg: string;
  dimsCm?: ParcelDims | undefined;
}) => Promise<{ route: string; currency: "CNY" | "USD"; cost: string; info?: Record<string, string | number> }[]>;

/**
 * 参考运价：物流商的实时报价接口还没接通（没有密钥）或暂时出错时，用它估算平台物流的运费。
 * 数值是按 4PX 小包常见价位定的参考值（人民币，首重 0.5 kg + 每 0.5 kg 续重，体积重除数 8000），
 * 不是签约价；接通实时报价后只在接口出错时才会用到。生产环境不启用（见 apps/api/src/index.ts）。
 */
export const REFERENCE_ROUTE = "4px-estimate";
export const REFERENCE_TARIFF: Record<Market, ShippingRule> = {
  US: { currency: "CNY", firstWeightKg: "0.5", firstPrice: "75", stepWeightKg: "0.5", stepPrice: "32", handlingDays: 0, transitDaysMin: 8, transitDaysMax: 15, volumetricDivisor: 8000 },
  TH: { currency: "CNY", firstWeightKg: "0.5", firstPrice: "38", stepWeightKg: "0.5", stepPrice: "14", handlingDays: 0, transitDaysMin: 5, transitDaysMax: 10, volumetricDivisor: 8000 },
  SA: { currency: "CNY", firstWeightKg: "0.5", firstPrice: "68", stepWeightKg: "0.5", stepPrice: "28", handlingDays: 0, transitDaysMin: 8, transitDaysMax: 15, volumetricDivisor: 8000 },
};

/**
 * 实时报价的缓存（每个 Worker 实例各自一份）：同一目的地、同样重量和尺寸 6 小时内不重复问物流商。
 * 商品页的估算和购物车报价都会走到这里；下单时以当时算出的运费为准，所以缓存不影响结算。
 */
export function cachedQuoter(live: CarrierQuoter, opts: { ttlMs?: number; max?: number } = {}): CarrierQuoter {
  const ttl = opts.ttlMs ?? 6 * 3600_000;
  const max = opts.max ?? 500;
  const cache = new Map<string, { at: number; routes: Awaited<ReturnType<CarrierQuoter>> }>();
  return async (req) => {
    const d = req.dimsCm;
    // v2：线路带时效字段（info）。改了缓存内容的格式就换前缀，旧记录不再使用（不删除，过期后无人读）
    const key = ["v2", req.carrier, req.country, req.postalCode ?? "", req.city ?? "", req.state ?? "", req.weightKg, d ? `${d.length}x${d.width}x${d.height}` : ""].join("|");
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.routes;
    const routes = await live(req);
    if (routes.length) {
      if (cache.size >= max) cache.delete(cache.keys().next().value!);
      cache.set(key, { at: Date.now(), routes });
    }
    return routes;
  };
}

/**
 * 数据库里的报价缓存（carrier_quotes 表，24 小时；每天的定时任务会预先刷新在售商品的报价）：Worker 实例之间共享，商品页第二次打开就不用再等物流商。
 * 参考运价的估算不缓存；缓存读写出错时直接去问物流商。
 */
export function dbCachedQuoter(db: Sql, live: CarrierQuoter, ttlHours = 24): CarrierQuoter {
  return async (req) => {
    const d = req.dimsCm;
    // v2：线路带时效字段（info）。改了缓存内容的格式就换前缀，旧记录不再使用（不删除，过期后无人读）
    const key = ["v2", req.carrier, req.country, req.postalCode ?? "", req.city ?? "", req.state ?? "", req.weightKg, d ? `${d.length}x${d.width}x${d.height}` : ""].join("|");
    const hit = await db
      .query<{ routes: unknown }>("SELECT routes FROM carrier_quotes WHERE key = $1 AND quoted_at > now() - make_interval(hours => $2::int)", [key, ttlHours])
      .then((r) => r.rows[0])
      .catch(() => undefined);
    if (hit) return (typeof hit.routes === "string" ? JSON.parse(hit.routes) : hit.routes) as Awaited<ReturnType<CarrierQuoter>>;
    const routes = await live(req);
    if (routes.length && !routes.some((r) => r.route === REFERENCE_ROUTE)) {
      await db
        .query(
          "INSERT INTO carrier_quotes (key, routes, quoted_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET routes = EXCLUDED.routes, quoted_at = now()",
          [key, JSON.stringify(routes)],
        )
        .catch(() => undefined);
    }
    return routes;
  };
}

/** 实时报价的最近状态（每个 Worker 实例各自记录），在 /health 里显示，用来排查"为什么还是估算" */
export type CarrierStatus = { live: boolean; lastOkAt: string | null; lastError: string | null; lastErrorAt: string | null };

/** 在实时报价前面包一层：没有实时报价器、报价出错或没有线路时，改用参考运价 */
export function withReferenceRates(live: CarrierQuoter | null): CarrierQuoter & { status: CarrierStatus } {
  const status: CarrierStatus = { live: Boolean(live), lastOkAt: null, lastError: null, lastErrorAt: null };
  const quoter = async (req: Parameters<CarrierQuoter>[0]) => {
    if (live) {
      try {
        const routes = await live(req);
        if (routes.length) {
          status.lastOkAt = new Date().toISOString();
          return routes;
        }
        status.lastError = `no route to ${req.country} for ${req.weightKg} kg`;
        status.lastErrorAt = new Date().toISOString();
      } catch (e) {
        // 实时报价暂时不可用，下面用参考运价
        status.lastError = (e instanceof Error ? e.message : String(e)).slice(0, 300);
        status.lastErrorAt = new Date().toISOString();
      }
    }
    const rule = REFERENCE_TARIFF[req.country];
    return [{ route: REFERENCE_ROUTE, currency: rule.currency, cost: shippingCost(rule, chargeableWeightKg(req.weightKg, req.dimsCm, rule.volumetricDivisor)) }];
  };
  return Object.assign(quoter, { status });
}

/** 计费重：有体积重除数和尺寸时取实重和体积重中较大的一个 */
export function chargeableWeightKg(weightKg: string, dims: ParcelDims | undefined, divisor: number | undefined): string {
  if (!dims || !divisor) return weightKg;
  const volumetric = (dims.length * dims.width * dims.height) / divisor;
  const actual = Number(weightKg);
  return volumetric > actual ? (Math.ceil(volumetric * 1000) / 1000).toFixed(3) : weightKg;
}

/** 从规格事实读尺寸（厘米）；长宽高缺一个就返回 null */
export function packageDimsCm(facts: readonly Fact[]): ParcelDims | null {
  const cm = (key: string) => {
    const f = facts.find((x) => x.key === key);
    if (!f || typeof f.value !== "string") return null;
    const v = Number(f.value);
    if (!Number.isFinite(v) || v <= 0) return null;
    return f.unit === "MMT" ? v / 10 : f.unit === "MTR" ? v * 100 : f.unit === "CMT" ? v : null;
  };
  const [a, b, c] = [cm("schema:depth"), cm("schema:width"), cm("schema:height")];
  if (a === null || b === null || c === null) return null;
  const [length, width, height] = [a, b, c].sort((x, y) => y - x) as [number, number, number];
  return { length, width, height };
}

/** 多件商品装一个包裹的大致尺寸：长、宽取最大的一件，高按总体积折算 */
export function combineDims(parts: { dims: ParcelDims; qty: number }[]): ParcelDims | undefined {
  if (!parts.length) return undefined;
  const length = Math.max(...parts.map((p) => p.dims.length));
  const width = Math.max(...parts.map((p) => p.dims.width));
  const volume = parts.reduce((v, p) => v + p.dims.length * p.dims.width * p.dims.height * p.qty, 0);
  return { length, width, height: Math.max(1, Math.ceil(volume / (length * width))) };
}

export const shippingEvents = {
  SupplierShippingDeclared: z
    .object({ supplierId: id, market: z.enum(MARKETS), rule: anyShippingRule, provenance: provenanceLevel })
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

export async function shippingRuleFor(db: Sql, supplierId: string, market: string): Promise<AnyShippingRule | null> {
  const { rows } = await db.query<{ rule: unknown }>("SELECT rule FROM shipping_view WHERE supplier_id = $1 AND market = $2", [supplierId, market]);
  const r = rows[0];
  return r ? (anyShippingRule.parse(typeof r.rule === "string" ? JSON.parse(r.rule) : r.rule) as AnyShippingRule) : null;
}

export type ShippingQuote = {
  /** supplier：商家自己发货、运费付给商家；carrier:4px：平台物流、运费付给物流商 */
  payee: string;
  route: string;
  currency: "CNY" | "USD";
  cost: string;
  costUsd: string;
  priceUsd: string;
  etaDays: { min: number; max: number };
};

/**
 * 按规则报运费。平台物流取所有线路，按价格从低到高；商家模板只有一条。
 * 下单时用最便宜的一条；产品页显示最低到最高的区间（大致报价）。
 */
export async function shippingOptions(
  rule: AnyShippingRule,
  input: { market: Market; weightKg: string; dimsCm?: ParcelDims | undefined; postalCode?: string | undefined; city?: string | undefined; state?: string | undefined },
  deps: { rate(currency: string): Promise<{ usdRate: string } | null>; carriers?: CarrierQuoter | undefined },
): Promise<ShippingQuote[]> {
  const toUsd = async (currency: "CNY" | "USD", cost: string) => {
    if (currency === "USD") return cost;
    const r = await deps.rate(currency);
    if (!r) throw new DomainError("FX_UNAVAILABLE", `no exchange rate for ${currency}`);
    return convertToUsd(cost, r.usdRate);
  };
  if (!isPlatform(rule)) {
    const cost = shippingCost(rule, chargeableWeightKg(input.weightKg, input.dimsCm, rule.volumetricDivisor));
    const costUsd = await toUsd(rule.currency, cost);
    return [
      {
        payee: "supplier",
        route: rule.carrier ?? "supplier",
        currency: rule.currency,
        cost,
        costUsd,
        priceUsd: shippingPriceUsd(costUsd),
        etaDays: { min: rule.handlingDays + rule.transitDaysMin, max: rule.handlingDays + rule.transitDaysMax },
      },
    ];
  }
  if (!deps.carriers) throw new DomainError("FX_UNAVAILABLE", "platform logistics is not configured yet");
  let routes: Awaited<ReturnType<CarrierQuoter>>;
  try {
    routes = await deps.carriers({ carrier: rule.carrier, country: input.market, postalCode: input.postalCode, city: input.city, state: input.state, weightKg: input.weightKg, dimsCm: input.dimsCm });
  } catch (e) {
    throw new DomainError("INCOMPLETE", `${rule.carrier} could not quote this parcel right now: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!routes.length) throw new DomainError("INCOMPLETE", `${rule.carrier} has no route to ${input.market} for this parcel`);
  const out: ShippingQuote[] = [];
  for (const r of routes) {
    const transit =
      r.route === REFERENCE_ROUTE
        ? { min: REFERENCE_TARIFF[input.market].transitDaysMin, max: REFERENCE_TARIFF[input.market].transitDaysMax }
        : (routeTransitDays(r.info) ?? PLATFORM_TRANSIT_DAYS[input.market]);
    const costUsd = await toUsd(r.currency, r.cost);
    out.push({
      payee: `carrier:${rule.carrier}`,
      route: r.route,
      currency: r.currency,
      cost: formatAmount(parseAmount(r.cost)),
      costUsd,
      priceUsd: shippingPriceUsd(costUsd),
      etaDays: { min: rule.handlingDays + transit.min, max: rule.handlingDays + transit.max },
    });
  }
  return out.sort((a, b) => (parseAmount(a.priceUsd) < parseAmount(b.priceUsd) ? -1 : 1));
}

/** 买家看到的配送速度档位：最便宜的是 economy，最快的是 express，中间的是 standard */
export type DeliveryTier = "economy" | "standard" | "express";
export type DeliveryOption = { route: string; tier: DeliveryTier; priceUsd: string; etaDays: { min: number; max: number } };

/**
 * 给买家选的线路：从便宜到贵，只留"更贵就必须更快"的线路（又贵又不快的去掉），
 * 最多三条（最便宜、最快、中间一条性价比最高的）。只有一条时不用选。
 */
export function deliveryChoices(quotes: ShippingQuote[]): DeliveryOption[] {
  const sorted = [...quotes].sort((a, b) => {
    const d = parseAmount(a.priceUsd) - parseAmount(b.priceUsd);
    return d !== 0n ? (d < 0n ? -1 : 1) : a.etaDays.max - b.etaDays.max || a.etaDays.min - b.etaDays.min;
  });
  const kept: ShippingQuote[] = [];
  for (const q of sorted) {
    const last = kept[kept.length - 1];
    if (!last || q.etaDays.max < last.etaDays.max || (q.etaDays.max === last.etaDays.max && q.etaDays.min < last.etaDays.min)) kept.push(q);
  }
  // 超过三条时，中间那条选"每多花 1 美元省下最多天数"的（多花的钱加 0.50 美元，避免几乎同价时除以零）
  let picked = kept;
  if (kept.length > 3) {
    const base = kept[0]!;
    const cushion = parseAmount("0.50");
    const score = (q: ShippingQuote) => ({ days: BigInt(base.etaDays.max - q.etaDays.max), cost: parseAmount(q.priceUsd) - parseAmount(base.priceUsd) + cushion });
    let mid = kept[1]!;
    for (const q of kept.slice(2, -1)) {
      const a = score(q);
      const b = score(mid);
      if (a.days * b.cost > b.days * a.cost) mid = q;
    }
    picked = [base, mid, kept[kept.length - 1]!];
  }
  return picked.map((q, i) => ({
    route: q.route,
    tier: i === 0 ? "economy" : i === picked.length - 1 ? "express" : "standard",
    priceUsd: q.priceUsd,
    etaDays: q.etaDays,
  }));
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
    async declare(db: Db, actor: Actor, input: { supplierId: string; market: Market; rule: AnyShippingRule }, opts: CommandOptions = {}) {
      const rule = anyShippingRule.parse(input.rule);
      if (!isPlatform(rule) && rule.transitDaysMax < rule.transitDaysMin) throw new DomainError("INCOMPLETE", "transitDaysMax must be ≥ transitDaysMin");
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
