import { and, desc, eq, inArray, max, sql } from "drizzle-orm";
import { z } from "zod";
import { categories, costRecords, evidenceFiles, factValues, priceVersions, products, skus } from "@maollar/db";
import { parseAmount } from "@maollar/shared";
import type { Db } from "../deps.js";
import { HttpError } from "../lib/http.js";

export const FACT_KEY = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

const factValue = z.union([z.string().trim().min(1).max(2000), z.number().finite(), z.boolean()]);
const decimal = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,4})?$/, "decimal with up to 4 places");

export const currencySchema = z.enum(["CNY", "USD", "HKD"]);

export const skuInput = z.object({
  supplierSku: z.string().trim().min(1).max(100),
  unitCost: decimal,
  currency: currencySchema,
  facts: z.record(z.string().regex(FACT_KEY), factValue).default({}),
});

const localized = z
  .object({ zh: z.string().trim().min(1).max(300).optional(), en: z.string().trim().min(1).max(300).optional() })
  .refine((v) => v.zh || v.en, "title needs zh or en");

export const productInput = z.object({
  categorySlug: z.string().trim().max(100).optional(),
  title: localized,
  description: z.object({ zh: z.string().max(5000).optional(), en: z.string().max(5000).optional() }).default({}),
  skus: z.array(skuInput).min(1).max(100),
});

export type ProductInput = z.infer<typeof productInput>;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function resolveCategory(tx: Tx | Db, slug?: string) {
  if (!slug) return null;
  const [cat] = await tx.select({ id: categories.id }).from(categories).where(eq(categories.slug, slug)).limit(1);
  if (!cat) throw new HttpError(422, "unknown_category", slug);
  return cat.id;
}

/** 新建商品草稿：商品、SKU、供应商声明的事实（版本 1）、成本记录。 */
export async function createProduct(db: Db, supplierId: string, accountId: string, input: ProductInput) {
  const skuCodes = input.skus.map((s) => s.supplierSku);
  if (new Set(skuCodes).size !== skuCodes.length) throw new HttpError(422, "duplicate_sku_in_product");
  for (const s of input.skus) if (parseAmount(s.unitCost) <= 0n) throw new HttpError(422, "cost_must_be_positive", s.supplierSku);

  return db.transaction(async (tx) => {
    const categoryId = await resolveCategory(tx, input.categorySlug);
    const [product] = await tx
      .insert(products)
      .values({ supplierId, categoryId, status: "draft", title: input.title, description: input.description })
      .returning();
    for (const s of input.skus) {
      const [sku] = await tx.insert(skus).values({ productId: product!.id, supplierSku: s.supplierSku }).returning();
      const facts = Object.entries(s.facts);
      if (facts.length) {
        await tx.insert(factValues).values(
          facts.map(([attributeKey, value]) => ({
            skuId: sku!.id,
            attributeKey,
            value,
            provenance: "supplier_declared" as const,
            version: 1,
          })),
        );
      }
      await tx.insert(costRecords).values({ skuId: sku!.id, currency: s.currency, unitCost: s.unitCost, recordedBy: accountId });
    }
    return product!;
  });
}

/** 修改 SKU：事实写新版本、成本写新记录，旧记录全部保留。 */
export async function updateSku(
  db: Db,
  skuId: string,
  accountId: string,
  input: { facts?: Record<string, string | number | boolean>; unitCost?: string; currency?: "CNY" | "USD" | "HKD" },
) {
  return db.transaction(async (tx) => {
    const entries = Object.entries(input.facts ?? {});
    if (entries.length) {
      const current = await tx
        .select({ key: factValues.attributeKey, v: max(factValues.version) })
        .from(factValues)
        .where(and(eq(factValues.skuId, skuId), inArray(factValues.attributeKey, entries.map(([k]) => k))))
        .groupBy(factValues.attributeKey);
      const versions = new Map(current.map((r) => [r.key, r.v ?? 0]));
      await tx.insert(factValues).values(
        entries.map(([attributeKey, value]) => ({
          skuId,
          attributeKey,
          value,
          provenance: "supplier_declared" as const,
          version: (versions.get(attributeKey) ?? 0) + 1,
        })),
      );
    }
    if (input.unitCost !== undefined) {
      if (!input.currency) throw new HttpError(422, "currency_required");
      if (parseAmount(input.unitCost) <= 0n) throw new HttpError(422, "cost_must_be_positive");
      await tx.insert(costRecords).values({ skuId, currency: input.currency, unitCost: input.unitCost, recordedBy: accountId });
    }
  });
}

/** 每个 SKU、每个属性的最新事实。 */
export async function latestFacts(db: Db, skuIds: string[]) {
  if (skuIds.length === 0) return new Map<string, Record<string, { value: unknown; provenance: string; version: number }>>();
  const rows = await db
    .selectDistinctOn([factValues.skuId, factValues.attributeKey], {
      skuId: factValues.skuId,
      key: factValues.attributeKey,
      value: factValues.value,
      provenance: factValues.provenance,
      version: factValues.version,
    })
    .from(factValues)
    .where(inArray(factValues.skuId, skuIds))
    .orderBy(factValues.skuId, factValues.attributeKey, desc(factValues.version));
  const out = new Map<string, Record<string, { value: unknown; provenance: string; version: number }>>();
  for (const r of rows) {
    const facts = out.get(r.skuId) ?? {};
    facts[r.key] = { value: r.value, provenance: r.provenance, version: r.version };
    out.set(r.skuId, facts);
  }
  return out;
}

export async function latestCosts(db: Db, skuIds: string[]) {
  if (skuIds.length === 0) return new Map<string, typeof costRecords.$inferSelect>();
  const rows = await db
    .selectDistinctOn([costRecords.skuId])
    .from(costRecords)
    .where(inArray(costRecords.skuId, skuIds))
    .orderBy(costRecords.skuId, desc(costRecords.createdAt), desc(costRecords.id));
  return new Map(rows.map((r) => [r.skuId, r]));
}

export async function latestPrices(db: Db, skuIds: string[]) {
  if (skuIds.length === 0) return new Map<string, typeof priceVersions.$inferSelect>();
  const rows = await db
    .selectDistinctOn([priceVersions.skuId])
    .from(priceVersions)
    .where(inArray(priceVersions.skuId, skuIds))
    .orderBy(priceVersions.skuId, desc(priceVersions.version));
  return new Map(rows.map((r) => [r.skuId, r]));
}

/** 商品完整视图：SKU、最新事实、成本（仅供应商和后台可见）、最新价格、附件。 */
export async function productDetail(db: Db, productId: string, opts: { includeCost: boolean }) {
  const [product] = await db.select().from(products).where(eq(products.id, productId)).limit(1);
  if (!product) return null;
  const skuRows = await db.select().from(skus).where(eq(skus.productId, productId)).orderBy(skus.createdAt, skus.id);
  const ids = skuRows.map((s) => s.id);
  const [facts, costs, prices, files] = await Promise.all([
    latestFacts(db, ids),
    opts.includeCost ? latestCosts(db, ids) : Promise.resolve(new Map<string, typeof costRecords.$inferSelect>()),
    latestPrices(db, ids),
    db
      .select({ id: evidenceFiles.id, kind: evidenceFiles.kind, contentType: evidenceFiles.contentType, sha256: evidenceFiles.sha256 })
      .from(evidenceFiles)
      .where(eq(evidenceFiles.productId, productId)),
  ]);
  return {
    id: product.id,
    supplierId: product.supplierId,
    status: product.status,
    title: product.title,
    description: product.description,
    reviewNote: product.reviewNote,
    createdAt: product.createdAt,
    files,
    skus: skuRows.map((s) => {
      const cost = costs.get(s.id);
      const price = prices.get(s.id);
      return {
        id: s.id,
        supplierSku: s.supplierSku,
        active: s.active,
        facts: facts.get(s.id) ?? {},
        ...(opts.includeCost && cost ? { cost: { currency: cost.currency, unitCost: cost.unitCost } } : {}),
        price: price ? { usd: price.priceUsd, version: price.version, hash: price.hash } : null,
      };
    }),
  };
}

export const countSkus = (db: Db, productId: string) =>
  db.select({ n: sql<number>`count(*)::int` }).from(skus).where(eq(skus.productId, productId));
