import type { Actor, Db, Sql, StoredEvent } from "@maollar/core";
import {
  computeZeroProfitPrice,
  convertToUsd,
  fundRateBps,
  OPERATING_BUDGET_BPS,
  parseAmount,
  tierAt,
} from "@maollar/shared";
import { z } from "zod";
import {
  actsForSupplier,
  bytes,
  contentHash,
  decimal,
  defaultProvenance,
  DomainError,
  eventInput,
  id,
  loadStream,
  localized,
  mime,
  newId,
  provenanceLevel,
  reasonCode,
  requireAdmin,
  requireHumanSupplier,
  requireSupplier,
  sha256,
  usd,
  type CommandOptions,
} from "./common.js";
import type { DomainKernel } from "./kernel.js";
import { getSupplier } from "./supplier.js";

/**
 * 商品上架（AI 友好）：
 * - 商家把任何素材丢进来（照片、视频、文字、自家店铺链接、表格）→ ProductSourceAdded / ProductMediaAdded；
 * - AI 识别并整理成结构化商品：标题、多语言描述、规格、事实、成本 → 来源等级 ai_inferred；
 * - 商家本人核对摘要后确认属实 → ProductAttested（绑定内容哈希），AI 不能代签；
 * - 平台审核通过 → ProductApproved + 每个 SKU 的零利润价格版本 PriceVersionPublished。
 * 确认之后的任何改动都会让商品退回草稿，需要重新确认。
 */

export const PRODUCT_STREAM = "product";

/** 支付渠道费率假设（定价用）；按实际签约费率调整 */
export const PRICING = { variableFeeBps: 290, fixedFeesUsd: "0" } as const;

// ---------- 商品事实词表（对齐 schema.org / GS1，单位用 UN/CEFACT 代码） ----------

export const FACT_KEYS: Record<string, { units?: readonly string[]; description: string }> = {
  "schema:brand": { description: "Brand name" },
  "schema:model": { description: "Model number" },
  "schema:material": { description: "Main material" },
  "schema:color": { description: "Colour" },
  "schema:size": { description: "Size label" },
  "schema:weight": { units: ["KGM", "GRM"], description: "Net weight" },
  "schema:width": { units: ["MMT", "CMT", "MTR"], description: "Width" },
  "schema:height": { units: ["MMT", "CMT", "MTR"], description: "Height" },
  "schema:depth": { units: ["MMT", "CMT", "MTR"], description: "Depth" },
  "schema:countryOfOrigin": { description: "ISO 3166-1 alpha-2 country of manufacture" },
  "gs1:gtin": { description: "GTIN / barcode" },
  "gs1:netContent": { units: ["MLT", "LTR", "GRM", "KGM", "H87"], description: "Net content" },
  "x:packageWeight": { units: ["KGM", "GRM"], description: "Shipping weight with packaging" },
  "x:warranty": { description: "Warranty terms" },
};

/**
 * 买家端 AI 需要的最少事实（平台定义，由平台的 AI 从商家素材中补齐，商家只需确认）。
 * 运输重量和原产地决定运费、关税和能否进口，必须有；按品类的要求后续加入 CATEGORY_FACTS。
 */
export const REQUIRED_FACTS = ["x:packageWeight", "schema:countryOfOrigin"] as const;
export const CATEGORY_FACTS: Record<string, readonly string[]> = {};

export function requiredFactsFor(category: string): string[] {
  const extra = Object.entries(CATEGORY_FACTS)
    .filter(([prefix]) => category === prefix || category.startsWith(prefix + "."))
    .flatMap(([, keys]) => keys);
  return [...new Set([...REQUIRED_FACTS, ...extra])];
}

/** 事实键与单位的校验（模型输出和事件共用） */
export function checkFact(f: { key: string; unit?: string | undefined }, ctx: z.RefinementCtx) {
  const spec = FACT_KEYS[f.key];
  if (!spec && !f.key.startsWith("x:")) ctx.addIssue({ code: "custom", message: `unknown fact key ${f.key}; use x:* for custom facts` });
  if (spec?.units && (!f.unit || !spec.units.includes(f.unit))) {
    ctx.addIssue({ code: "custom", message: `${f.key} needs a unit in ${spec.units.join(", ")}` });
  }
}

/** 不带校验的基础结构（zod 4 里带 refine 的对象不能再 omit/pick） */
export const factShape = z
  .object({
    key: z.string().regex(/^(schema|gs1|x):[A-Za-z][A-Za-z0-9]*$/),
    value: z.union([z.string().min(1).max(500), localized(500)]),
    unit: z.string().regex(/^[A-Z0-9]{2,3}$/).optional(),
    provenance: provenanceLevel,
    /** 0–100 */
    confidence: z.number().int().min(0).max(100).optional(),
  })
  .strict();
export const fact = factShape.superRefine(checkFact);
export type Fact = z.infer<typeof fact>;

const details = {
  title: localized(200),
  category: z.string().regex(/^[a-z0-9]+(\.[a-z0-9-]+)*$/),
  description: localized(8000),
};

export const productEvents = {
  ProductDrafted: z.object({ productId: id, supplierId: id, ...details }).strict(),
  ProductDetailsRevised: z.object({ productId: id, ...details }).strict(),
  ProductSourceAdded: z
    .object({ productId: id, sourceId: id, kind: z.enum(["file", "url", "text"]), sha256 })
    .strict(),
  ProductMediaAdded: z
    .object({
      productId: id,
      mediaId: id,
      sha256,
      mime,
      bytes,
      role: z.enum(["image", "video"]),
      /** AI 处理过的图片：原图哈希（必须是本商品已有的媒体或素材） */
      derivedFrom: sha256.optional(),
      edit: z.string().max(200).optional(),
      provenance: provenanceLevel,
    })
    .strict(),
  ProductMediaRemoved: z.object({ productId: id, mediaId: id }).strict(),
  SkuDeclared: z
    .object({
      productId: id,
      skuId: id,
      attributes: z.record(z.string().regex(/^[a-z][a-zA-Z0-9]*$/), z.string().min(1).max(100)),
      facts: z.array(fact).max(100),
      mediaIds: z.array(id).max(20).optional(),
    })
    .strict(),
  SkuRemoved: z.object({ productId: id, skuId: id }).strict(),
  SkuCostRecorded: z
    .object({
      productId: id,
      skuId: id,
      /** 商家报价（出厂价，含发给买家的运费以外的全部成本） */
      currency: z.string().length(3),
      amount: decimal,
      usdRate: decimal,
      rateSource: z.string().max(100),
      rateAt: z.string().datetime(),
      costUsd: usd,
      moq: z.number().int().min(1).max(1_000_000),
      leadTimeDays: z.number().int().min(0).max(365),
      provenance: provenanceLevel,
    })
    .strict(),
  SkuEvidenceAttached: z
    .object({
      productId: id,
      skuId: id,
      evidenceId: id,
      kind: z.enum(["test_report", "certificate", "factory_video", "invoice", "sample_photo", "other"]),
      factKeys: z.array(z.string()).max(50),
      sha256,
      mime,
      bytes,
    })
    .strict(),
  ProductAttested: z.object({ productId: id, contentHash: sha256, statement: z.literal("product-content/v1") }).strict(),
  ProductApproved: z.object({ productId: id }).strict(),
  ProductRejected: z.object({ productId: id, reasonCode, note: z.string().max(1000).optional() }).strict(),
  /** 下架：商家自己停售，或平台下架（违规、示例数据清理等）。下架后不再出现在目录里，也不能下单；已有订单不受影响 */
  ProductDelisted: z.object({ productId: id, by: z.enum(["supplier", "admin"]), note: z.string().max(1000).optional() }).strict(),
  /** 重新上架：按当前汇率和档位重新发布价格（同时写 PriceVersionPublished） */
  ProductRelisted: z.object({ productId: id }).strict(),
  PriceVersionPublished: z
    .object({
      productId: id,
      skuId: id,
      version: z.number().int().min(1),
      tier: z.number().int().min(1),
      fundRateBps: z.number().int(),
      operatingRateBps: z.number().int(),
      variableFeeBps: z.number().int(),
      priceUsd: usd,
      /** 商家原币报价与折算所用汇率（人民币应付按原价记账，美元仅用于定价） */
      costCurrency: z.string().length(3),
      costAmount: decimal,
      usdRate: decimal,
      rateSource: z.string().max(100),
      rateAt: z.string().datetime(),
      costUsd: usd,
      fixedFeesUsd: usd,
      variableFeesUsd: usd,
      fundReserveUsd: usd,
      operatingBudgetUsd: usd,
      platformProfitUsd: z.literal("0.00000000"),
    })
    .strict(),
};

export type ProductStatus = "none" | "draft" | "attested" | "approved" | "rejected" | "delisted";

type Sku = {
  attributes: Record<string, string>;
  facts: Fact[];
  mediaIds: string[];
  cost: Record<string, unknown> | null;
  evidence: { evidenceId: string; kind: string; sha256: string; factKeys: string[] }[];
  priceVersion: number;
};

export type ProductState = {
  version: number;
  status: ProductStatus;
  /** 最近一次下架是谁做的：平台下架的只能由平台重新上架 */
  delistedBy: "supplier" | "admin" | null;
  supplierId: string | null;
  details: { title: Record<string, string>; category: string; description: Record<string, string> } | null;
  sources: { sourceId: string; kind: string; sha256: string }[];
  media: { mediaId: string; sha256: string; mime: string; role: string; derivedFrom?: string | undefined }[];
  skus: Map<string, Sku>;
};

/** 商家可编辑的事件：确认或上架之后出现，商品退回草稿 */
const EDITS = new Set([
  "ProductDetailsRevised",
  "ProductSourceAdded",
  "ProductMediaAdded",
  "ProductMediaRemoved",
  "SkuDeclared",
  "SkuRemoved",
  "SkuCostRecorded",
  "SkuEvidenceAttached",
]);

export function evolveProduct(events: readonly StoredEvent[]): ProductState {
  const s: ProductState = { version: 0, status: "none", delistedBy: null, supplierId: null, details: null, sources: [], media: [], skus: new Map() };
  for (const e of events) {
    s.version = e.streamVersion;
    const p = e.public as Record<string, any>;
    if (EDITS.has(e.type) && s.status !== "draft") s.status = "draft";
    switch (e.type) {
      case "ProductDrafted":
        s.status = "draft";
        s.supplierId = p.supplierId;
        s.details = { title: p.title, category: p.category, description: p.description };
        break;
      case "ProductDetailsRevised":
        s.details = { title: p.title, category: p.category, description: p.description };
        break;
      case "ProductSourceAdded":
        s.sources.push({ sourceId: p.sourceId, kind: p.kind, sha256: p.sha256 });
        break;
      case "ProductMediaAdded":
        s.media.push({ mediaId: p.mediaId, sha256: p.sha256, mime: p.mime, role: p.role, ...(p.derivedFrom ? { derivedFrom: p.derivedFrom } : {}) });
        break;
      case "ProductMediaRemoved":
        s.media = s.media.filter((m) => m.mediaId !== p.mediaId);
        break;
      case "SkuDeclared": {
        const prev = s.skus.get(p.skuId);
        s.skus.set(p.skuId, {
          attributes: p.attributes,
          facts: p.facts,
          mediaIds: p.mediaIds ?? [],
          cost: prev?.cost ?? null,
          evidence: prev?.evidence ?? [],
          priceVersion: prev?.priceVersion ?? 0,
        });
        break;
      }
      case "SkuRemoved":
        s.skus.delete(p.skuId);
        break;
      case "SkuCostRecorded": {
        const sku = s.skus.get(p.skuId);
        if (sku) sku.cost = p;
        break;
      }
      case "SkuEvidenceAttached": {
        const sku = s.skus.get(p.skuId);
        if (sku) sku.evidence.push({ evidenceId: p.evidenceId, kind: p.kind, sha256: p.sha256, factKeys: p.factKeys });
        break;
      }
      case "ProductAttested":
        s.status = "attested";
        break;
      case "ProductApproved":
        s.status = "approved";
        break;
      case "ProductRejected":
        s.status = "rejected";
        break;
      case "ProductDelisted":
        s.status = "delisted";
        s.delistedBy = p.by;
        break;
      case "ProductRelisted":
        s.status = "approved";
        s.delistedBy = null;
        break;
      case "PriceVersionPublished": {
        const sku = s.skus.get(p.skuId);
        if (sku) sku.priceVersion = p.version;
        break;
      }
    }
  }
  return s;
}

/** 商家确认的内容：商品详情、全部 SKU 的事实与成本、媒体和证据的哈希 */
export function productAttestationContent(s: ProductState) {
  const skus = [...s.skus.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([skuId, k]) => ({
      skuId,
      attributes: k.attributes,
      facts: k.facts.map(({ confidence: _, provenance: __, ...f }) => f),
      cost: k.cost ? { currency: k.cost.currency, amount: k.cost.amount, costUsd: k.cost.costUsd, moq: k.cost.moq, leadTimeDays: k.cost.leadTimeDays } : null,
      evidence: k.evidence.map((e) => e.sha256).sort(),
    }));
  return {
    statement: "product-content/v1",
    details: s.details,
    media: s.media.map((m) => m.sha256).sort(),
    skus,
  } as const;
}

function missingForProduct(s: ProductState) {
  const missing: string[] = [];
  if (!s.details) missing.push("details");
  if (!s.media.some((m) => m.role === "image")) missing.push("image");
  if (s.skus.size === 0) missing.push("sku");
  const required = s.details ? requiredFactsFor(s.details.category) : [...REQUIRED_FACTS];
  for (const [skuId, k] of s.skus) {
    if (!k.cost) missing.push(`cost:${skuId}`);
    const have = new Set(k.facts.map((f) => f.key));
    for (const key of required) if (!have.has(key)) missing.push(`fact:${skuId}:${key}`);
  }
  return missing;
}

// ---------- 定价 ----------

export async function currentTier(db: Sql) {
  const { rows } = await db.query<{ progress: string }>("SELECT progress FROM gmv_state WHERE id = 1");
  return tierAt(parseAmount(String(rows[0]?.progress ?? "0")));
}

/** 同一次定价中每种货币只取一次汇率 */
export function rateCache(fx: FxProvider) {
  const cache = new Map<string, Promise<{ usdRate: string; source: string; at: string } | null>>();
  return (currency: string) => {
    if (currency === "USD") return Promise.resolve({ usdRate: "1", source: "identity", at: new Date(0).toISOString() });
    if (!cache.has(currency)) cache.set(currency, fx(currency));
    return cache.get(currency)!;
  };
}

/** 按当天汇率和当前档位计算零利润售价（价格版本的内容，不含编号） */
export async function priceFor(cost: Record<string, unknown>, tier: number, rates: ReturnType<typeof rateCache>) {
  const currency = String(cost.currency);
  const rate = await rates(currency);
  if (!rate) throw new DomainError("FX_UNAVAILABLE", `no exchange rate for ${currency}`);
  const costUsd = convertToUsd(String(cost.amount), rate.usdRate);
  return {
    tier,
    fundRateBps: fundRateBps(tier),
    operatingRateBps: OPERATING_BUDGET_BPS,
    variableFeeBps: PRICING.variableFeeBps,
    costCurrency: currency,
    costAmount: String(cost.amount),
    usdRate: rate.usdRate,
    rateSource: rate.source,
    rateAt: new Date(rate.at).toISOString(),
    ...computeZeroProfitPrice({
      costUsd,
      fixedFeesUsd: PRICING.fixedFeesUsd,
      variableFeeBps: PRICING.variableFeeBps,
      fundRateBps: fundRateBps(tier),
      operatingRateBps: OPERATING_BUDGET_BPS,
    }),
  };
}

/**
 * 每日重算（负责人 2026-12-03 确定）：按最新汇率和当前档位重算所有在售规格，
 * 售价有变化的发布新价格版本，只影响之后的新订单。返回发布的版本数。
 */
export async function repriceAll(db: Db, kernel: DomainKernel, fx: FxProvider, actor: Actor) {
  if (actor.kind !== "system" && actor.kind !== "admin") throw new DomainError("FORBIDDEN", "system only");
  const { rows } = await db.query<{ id: string }>("SELECT id FROM products_view WHERE status = 'approved' ORDER BY id");
  const tier = await currentTier(db);
  const rates = rateCache(fx);
  let published = 0;
  const failed: string[] = [];
  for (const { id: productId } of rows) {
    const s = await getProduct(db, productId);
    if (s.status !== "approved") continue;
    const { rows: current } = await db.query<{ id: string; price: unknown }>("SELECT id, price FROM skus_view WHERE product_id = $1", [productId]);
    const now = new Map(current.map((r) => [r.id, (typeof r.price === "string" ? JSON.parse(r.price) : r.price) as Record<string, unknown> | null]));
    const changes = [];
    try {
      for (const [skuId, k] of s.skus) {
        const next = await priceFor(k.cost!, tier, rates);
        const prev = now.get(skuId);
        if (!prev || prev.priceUsd !== next.priceUsd || prev.tier !== next.tier) changes.push({ skuId, version: k.priceVersion + 1, ...next });
      }
    } catch (e) {
      if (e instanceof DomainError && e.code === "FX_UNAVAILABLE") {
        failed.push(productId);
        continue;
      }
      throw e;
    }
    if (!changes.length) continue;
    await kernel.commitBatch(
      db,
      changes.map((p, i) => eventInput(actor, PRODUCT_STREAM, productId, s.version + i, "PriceVersionPublished", { productId, ...p })),
    );
    published += changes.length;
  }
  return { products: rows.length, published, failed };
}

export async function getProduct(db: Sql, productId: string) {
  const s = evolveProduct(await loadStream(db, PRODUCT_STREAM, productId));
  if (s.status === "none") throw new DomainError("NOT_FOUND", `product ${productId} not found`);
  return s;
}

/** 汇率来源：平台统一提供，商家不自报汇率 */
export type FxProvider = (currency: string) => Promise<{ usdRate: string; source: string; at: string } | null>;

export function productCommands(kernel: DomainKernel, fx: FxProvider) {
  async function editable(db: Db, actor: Actor, productId: string) {
    const s = await getProduct(db, productId);
    requireSupplier(actor, s.supplierId!);
    return s;
  }
  const write = (db: Db, actor: Actor, s: ProductState, productId: string, type: string, pub: Record<string, unknown>, opts: CommandOptions & { private?: Record<string, unknown> }) =>
    kernel.commit(db, eventInput(actor, PRODUCT_STREAM, productId, s.version, type, { productId, ...pub }, opts));

  return {
    async draft(
      db: Db,
      actor: Actor,
      input: { supplierId: string; productId?: string | undefined; title: Record<string, string>; category: string; description: Record<string, string> },
      opts: CommandOptions = {},
    ) {
      requireSupplier(actor, input.supplierId);
      const supplier = await getSupplier(db, input.supplierId);
      if (supplier.status === "invited") throw new DomainError("INVALID_STATE", "supplier has not joined yet");
      const productId = input.productId ?? newId("prd");
      // 新生成的编号不可能已有记录：不用去读
      const s = evolveProduct(input.productId ? await loadStream(db, PRODUCT_STREAM, productId) : []);
      if (s.status !== "none") throw new DomainError("ALREADY_EXISTS", `product ${productId} exists`);
      const r = await kernel.commit(db, eventInput(actor, PRODUCT_STREAM, productId, 0, "ProductDrafted", { ...input, productId }, opts));
      return { productId, seq: r.event.seq };
    },

    async revise(db: Db, actor: Actor, input: { productId: string; title: Record<string, string>; category: string; description: Record<string, string> }, opts: CommandOptions = {}) {
      const s = await editable(db, actor, input.productId);
      const { productId, ...rest } = input;
      return { seq: (await write(db, actor, s, productId, "ProductDetailsRevised", rest, opts)).event.seq };
    },

    /** 商家丢进来的原始素材：文件、链接或一段文字。内容进私有存储，日志只记哈希 */
    async addSource(
      db: Db,
      actor: Actor,
      input: { productId: string; kind: "file" | "url" | "text"; sha256: string; storageKey?: string | undefined; url?: string | undefined; text?: string | undefined },
      opts: CommandOptions = {},
    ) {
      const s = await editable(db, actor, input.productId);
      const sourceId = newId("src");
      const r = await write(db, actor, s, input.productId, "ProductSourceAdded", { sourceId, kind: input.kind, sha256: input.sha256 }, {
        ...opts,
        private: { storageKey: input.storageKey, url: input.url, text: input.text },
      });
      return { sourceId, seq: r.event.seq };
    },

    async addMedia(
      db: Db,
      actor: Actor,
      input: { productId: string; sha256: string; mime: string; bytes: number; role: "image" | "video"; storageKey: string; derivedFrom?: string | undefined; edit?: string | undefined },
      opts: CommandOptions = {},
    ) {
      const s = await editable(db, actor, input.productId);
      if (input.derivedFrom) {
        const known = new Set([...s.media.map((m) => m.sha256), ...s.sources.map((x) => x.sha256)]);
        if (!known.has(input.derivedFrom)) {
          throw new DomainError("INVALID_REFERENCE", "derivedFrom must be the hash of an original already added to this product");
        }
      }
      if (actor.kind === "agent" && !input.derivedFrom && input.role === "image") {
        // AI 生成或处理的图片必须能追溯到商家提供的原图
        throw new DomainError("INVALID_REFERENCE", "images added by an agent must reference the original they were derived from");
      }
      const mediaId = newId("med");
      const { storageKey, productId, ...pub } = input;
      const r = await write(db, actor, s, productId, "ProductMediaAdded", { ...pub, mediaId, provenance: defaultProvenance(actor) }, {
        ...opts,
        private: { storageKey },
      });
      return { mediaId, seq: r.event.seq };
    },

    async removeMedia(db: Db, actor: Actor, input: { productId: string; mediaId: string }, opts: CommandOptions = {}) {
      const s = await editable(db, actor, input.productId);
      if (!s.media.some((m) => m.mediaId === input.mediaId)) throw new DomainError("NOT_FOUND", "media not found");
      return { seq: (await write(db, actor, s, input.productId, "ProductMediaRemoved", { mediaId: input.mediaId }, opts)).event.seq };
    },

    /** 声明一个规格（SKU）的属性和事实；同一 skuId 再次声明即整体替换 */
    async declareSku(
      db: Db,
      actor: Actor,
      input: { productId: string; skuId?: string | undefined; attributes: Record<string, string>; facts: Omit<Fact, "provenance">[]; mediaIds?: string[] | undefined },
      opts: CommandOptions = {},
    ) {
      const s = await editable(db, actor, input.productId);
      const skuId = input.skuId ?? newId("sku");
      const known = new Set(s.media.map((m) => m.mediaId));
      for (const m of input.mediaIds ?? []) if (!known.has(m)) throw new DomainError("INVALID_REFERENCE", `unknown media ${m}`);
      const level = defaultProvenance(actor);
      const facts = input.facts.map((f) => ({ ...f, provenance: level }));
      const r = await write(db, actor, s, input.productId, "SkuDeclared", { skuId, attributes: input.attributes, facts, mediaIds: input.mediaIds }, opts);
      return { skuId, seq: r.event.seq };
    },

    async removeSku(db: Db, actor: Actor, input: { productId: string; skuId: string }, opts: CommandOptions = {}) {
      const s = await editable(db, actor, input.productId);
      if (!s.skus.has(input.skuId)) throw new DomainError("NOT_FOUND", "sku not found");
      return { seq: (await write(db, actor, s, input.productId, "SkuRemoved", { skuId: input.skuId }, opts)).event.seq };
    },

    /** 记录成本：商家用人民币报价即可，平台按当时汇率换算并固定 */
    async recordCost(
      db: Db,
      actor: Actor,
      input: { productId: string; skuId: string; currency: string; amount: string; moq: number; leadTimeDays: number },
      opts: CommandOptions = {},
    ) {
      const s = await editable(db, actor, input.productId);
      if (!s.skus.has(input.skuId)) throw new DomainError("NOT_FOUND", "sku not found");
      const currency = input.currency.toUpperCase();
      const rate = currency === "USD" ? { usdRate: "1", source: "identity", at: new Date().toISOString() } : await fx(currency);
      if (!rate) throw new DomainError("FX_UNAVAILABLE", `no exchange rate for ${currency}`);
      const costUsd = convertToUsd(input.amount, rate.usdRate);
      if (parseAmount(costUsd) <= 0n) throw new DomainError("INCOMPLETE", "cost must be positive");
      const r = await write(db, actor, s, input.productId, "SkuCostRecorded", {
        skuId: input.skuId,
        currency,
        amount: input.amount,
        usdRate: rate.usdRate,
        rateSource: rate.source,
        rateAt: new Date(rate.at).toISOString(),
        costUsd,
        moq: input.moq,
        leadTimeDays: input.leadTimeDays,
        provenance: defaultProvenance(actor),
      }, opts);
      return { costUsd, seq: r.event.seq };
    },

    /** 真实性证据：检测报告、证书、工厂视频、样品照片等 */
    async attachEvidence(
      db: Db,
      actor: Actor,
      input: { productId: string; skuId: string; kind: "test_report" | "certificate" | "factory_video" | "invoice" | "sample_photo" | "other"; factKeys: string[]; sha256: string; mime: string; bytes: number; storageKey: string },
      opts: CommandOptions = {},
    ) {
      const s = await editable(db, actor, input.productId);
      if (!s.skus.has(input.skuId)) throw new DomainError("NOT_FOUND", "sku not found");
      const evidenceId = newId("evd");
      const { storageKey, productId, ...pub } = input;
      const r = await write(db, actor, s, productId, "SkuEvidenceAttached", { ...pub, evidenceId }, { ...opts, private: { storageKey } });
      return { evidenceId, seq: r.event.seq };
    },

    /** 给商家看的确认摘要、内容哈希和缺项 */
    async attestationPreview(db: Db, actor: Actor, productId: string) {
      const s = await getProduct(db, productId);
      if (!actsForSupplier(actor, s.supplierId!) && actor.kind !== "admin") throw new DomainError("FORBIDDEN", "not allowed");
      const content = productAttestationContent(s);
      return { status: s.status, content, contentHash: await contentHash(content as never), missing: missingForProduct(s) };
    },

    /** 商家本人确认属实（唯一必须由人完成的一步），提交审核 */
    async attest(db: Db, actor: Actor, input: { productId: string; contentHash: string }, opts: CommandOptions = {}) {
      const s = await getProduct(db, input.productId);
      requireHumanSupplier(actor, s.supplierId!);
      if (s.status !== "draft" && s.status !== "rejected") throw new DomainError("INVALID_STATE", `product is ${s.status}`);
      const supplier = await getSupplier(db, s.supplierId!);
      if (supplier.status !== "approved") throw new DomainError("INVALID_STATE", "supplier is not approved yet");
      const missing = missingForProduct(s);
      if (missing.length) throw new DomainError("INCOMPLETE", "product is incomplete", { missing });
      const expected = await contentHash(productAttestationContent(s) as never);
      if (expected !== input.contentHash) throw new DomainError("CONTENT_CHANGED", "content changed since the preview; review again", { contentHash: expected });
      const r = await write(db, actor, s, input.productId, "ProductAttested", { contentHash: expected, statement: "product-content/v1" }, opts);
      return { seq: r.event.seq };
    },

    /** 审核通过时，同一事务写入审核结果和每个 SKU 的零利润价格版本 */
    /** 下架：商家（或代商家的 AI）下架自己的商品，或平台下架任何商品 */
    async delist(db: Db, actor: Actor, input: { productId: string; note?: string | undefined }, opts: CommandOptions = {}) {
      const s = await getProduct(db, input.productId);
      const by = actor.kind === "admin" ? "admin" : "supplier";
      if (by === "supplier") requireSupplier(actor, s.supplierId!);
      if (s.status !== "approved") throw new DomainError("INVALID_STATE", `product is ${s.status}`);
      const r = await write(db, actor, s, input.productId, "ProductDelisted", { by, ...(input.note ? { note: input.note } : {}) }, opts);
      return { seq: r.event.seq };
    },

    /** 重新上架：内容没改过才行（改过要重新盖章审核）；平台下架的只能由平台重新上架。价格按当前汇率和档位重新发布 */
    async relist(db: Db, actor: Actor, input: { productId: string }, opts: CommandOptions = {}) {
      const s = await getProduct(db, input.productId);
      if (actor.kind !== "admin") {
        requireSupplier(actor, s.supplierId!);
        if (s.delistedBy === "admin") throw new DomainError("FORBIDDEN", "delisted by the platform; only the platform can relist it");
      }
      if (s.status !== "delisted") throw new DomainError("INVALID_STATE", `product is ${s.status}`);
      const tier = await currentTier(db);
      const rates = rateCache(fx);
      const prices = [];
      for (const [skuId, k] of s.skus) prices.push({ skuId, version: k.priceVersion + 1, ...(await priceFor(k.cost!, tier, rates)) });
      const results = await kernel.commitBatch(db, [
        eventInput(actor, PRODUCT_STREAM, input.productId, s.version, "ProductRelisted", { productId: input.productId }, opts),
        ...prices.map((p, i) => eventInput(actor, PRODUCT_STREAM, input.productId, s.version + 1 + i, "PriceVersionPublished", { productId: input.productId, ...p })),
      ]);
      return { seq: results[0]!.event.seq };
    },

    async review(
      db: Db,
      actor: Actor,
      input: { productId: string; decision: "approve" | "reject"; reasonCode?: string | undefined; note?: string | undefined },
      opts: CommandOptions = {},
    ) {
      requireAdmin(actor);
      const s = await getProduct(db, input.productId);
      if (s.status !== "attested") throw new DomainError("INVALID_STATE", `product is ${s.status}`);
      if (input.decision === "reject") {
        const r = await write(db, actor, s, input.productId, "ProductRejected", { reasonCode: input.reasonCode ?? "OTHER", note: input.note }, opts);
        return { seq: r.event.seq, prices: [] };
      }
      const tier = await currentTier(db);
      const rates = rateCache(fx);
      const prices = [];
      for (const [skuId, k] of s.skus) prices.push({ skuId, version: k.priceVersion + 1, ...(await priceFor(k.cost!, tier, rates)) });
      const inputs = [
        eventInput(actor, PRODUCT_STREAM, input.productId, s.version, "ProductApproved", { productId: input.productId }, opts),
        ...prices.map((p, i) => eventInput(actor, PRODUCT_STREAM, input.productId, s.version + 1 + i, "PriceVersionPublished", { productId: input.productId, ...p })),
      ];
      const results = await kernel.commitBatch(db, inputs);
      return { seq: results[0]!.event.seq, prices: prices.map((p) => ({ skuId: p.skuId, priceUsd: p.priceUsd, version: p.version })) };
    },
  };
}
