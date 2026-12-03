import type { Sql } from "@maollar/core";
import { DomainError } from "./common.js";
import { FACT_KEYS, type Fact } from "./product.js";

/**
 * 公开商品目录（只读视图）。面向买家和买家的 AI：结构化事实带来源等级，
 * 价格带完整零利润拆分，并输出 schema.org JSON-LD。
 */

const parse = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

export function pick(text: Record<string, string> | string, lang: string): string {
  if (typeof text === "string") return text;
  return text[lang] ?? text[lang.split("-")[0]!] ?? text.en ?? text.zh ?? Object.values(text)[0] ?? "";
}

export type CatalogOptions = { mediaBaseUrl: string; lang?: string };

export async function searchProducts(
  db: Sql,
  input: { q?: string | undefined; category?: string | undefined; limit: number; after?: string | undefined },
  opts: CatalogOptions,
) {
  const lang = opts.lang ?? "en";
  const params: unknown[] = [];
  const where = ["p.status = 'approved'"];
  if (input.q) {
    params.push(`%${input.q.replace(/[%_\\]/g, (c) => "\\" + c)}%`);
    where.push(`(p.title::text ILIKE $${params.length} OR p.description::text ILIKE $${params.length})`);
  }
  if (input.category) {
    params.push(input.category, `${input.category}.%`);
    where.push(`(p.category = $${params.length - 1} OR p.category LIKE $${params.length})`);
  }
  if (input.after) {
    params.push(input.after);
    where.push(`p.id > $${params.length}`);
  }
  params.push(input.limit + 1);
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT p.id, p.title, p.category, p.media, p.supplier_id, sp.company_name, sp.company_name_en, sp.province, sp.city,
            (SELECT min((s.price->>'priceUsd')::numeric) FROM skus_view s WHERE s.product_id = p.id) AS from_price,
            (SELECT count(*) FROM skus_view s WHERE s.product_id = p.id) AS sku_count
       FROM products_view p JOIN suppliers_view sp ON sp.id = p.supplier_id
      WHERE ${where.join(" AND ")} ORDER BY p.id LIMIT $${params.length}`,
    params,
  );
  const page = rows.slice(0, input.limit);
  return {
    items: page.map((r) => {
      const media = parse(r.media) as { sha256: string; role: string }[];
      const image = media.find((m) => m.role === "image");
      return {
        productId: String(r.id),
        title: pick(parse(r.title), lang),
        category: String(r.category),
        supplierId: String(r.supplier_id),
        supplierName: String(r.company_name_en ?? r.company_name),
        location: `${r.city}, ${r.province}, CN`,
        fromPriceUsd: r.from_price === null ? null : Number(r.from_price).toFixed(2),
        skuCount: Number(r.sku_count),
        image: image ? `${opts.mediaBaseUrl}/${image.sha256}` : null,
      };
    }),
    next: rows.length > input.limit ? String(page[page.length - 1]!.id) : null,
  };
}

export async function getCatalogProduct(db: Sql, productId: string, opts: CatalogOptions): Promise<CatalogProduct & { jsonLd: Record<string, unknown> }> {
  const lang = opts.lang ?? "en";
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT p.*, s.company_name, s.company_name_en, s.province, s.city, s.attestation AS supplier_attestation
       FROM products_view p JOIN suppliers_view s ON s.id = p.supplier_id
      WHERE p.id = $1 AND p.status = 'approved'`,
    [productId],
  );
  const p = rows[0];
  if (!p) throw new DomainError("NOT_FOUND", `product ${productId} not found`);
  const { rows: skuRows } = await db.query<Record<string, unknown>>("SELECT * FROM skus_view WHERE product_id = $1 ORDER BY id", [productId]);

  const media = (parse(p.media) as { mediaId: string; sha256: string; mime: string; role: string; derivedFrom?: string; provenance: string }[]).map((m) => ({
    ...m,
    url: `${opts.mediaBaseUrl}/${m.sha256}`,
  }));
  const skus = skuRows.map((s) => {
    const price = parse(s.price) as Record<string, unknown> | null;
    const cost = parse(s.cost) as Record<string, unknown> | null;
    return {
      skuId: String(s.id),
      attributes: parse(s.attributes) as Record<string, string>,
      facts: (parse(s.facts) as Fact[]).map((f) => ({ ...f, value: pick(f.value as never, lang) })),
      evidence: parse(s.evidence) as { evidenceId: string; kind: string; sha256: string; factKeys: string[] }[],
      mediaIds: (parse(s.media_ids) ?? []) as string[],
      moq: cost ? Number(cost.moq) : null,
      leadTimeDays: cost ? Number(cost.leadTimeDays) : null,
      price: price,
    };
  });
  const title = pick(parse(p.title), lang);
  const description = pick(parse(p.description), lang);
  const product: CatalogProduct = {
    productId,
    title,
    description,
    category: String(p.category),
    supplier: {
      supplierId: String(p.supplier_id),
      name: String(p.company_name_en ?? p.company_name),
      location: `${p.city}, ${p.province}, CN`,
    },
    attestation: parse(p.attestation),
    media,
    skus,
  };
  return { ...product, jsonLd: toJsonLd(product, opts) };
}

export type CatalogProduct = {
  productId: string;
  title: string;
  description: string;
  category: string;
  supplier: { supplierId: string; name: string; location: string };
  attestation: unknown;
  media: { mediaId: string; sha256: string; mime: string; role: string; derivedFrom?: string; provenance: string; url: string }[];
  skus: {
    skuId: string;
    attributes: Record<string, string>;
    facts: (Omit<Fact, "value"> & { value: string })[];
    evidence: { evidenceId: string; kind: string; sha256: string; factKeys: string[] }[];
    mediaIds: string[];
    moq: number | null;
    leadTimeDays: number | null;
    price: Record<string, unknown> | null;
  }[];
};

/** schema.org JSON-LD：多个规格用 ProductGroup + hasVariant */
export function toJsonLd(p: CatalogProduct, _opts: CatalogOptions): Record<string, unknown> {
  const images = p.media.filter((m) => m.role === "image").map((m) => m.url);
  const variant = (s: CatalogProduct["skus"][number]) => {
    const node: Record<string, unknown> = {
      "@type": "Product",
      sku: s.skuId,
      name: [p.title, ...Object.values(s.attributes)].join(" / "),
      image: s.mediaIds.length ? p.media.filter((m) => s.mediaIds.includes(m.mediaId)).map((m) => m.url) : images,
      additionalProperty: [] as unknown[],
    };
    for (const f of s.facts) {
      const q = f.unit ? { "@type": "QuantitativeValue", value: Number(f.value), unitCode: f.unit } : f.value;
      switch (f.key) {
        case "schema:weight":
        case "schema:width":
        case "schema:height":
        case "schema:depth":
          node[f.key.slice(7)] = q;
          break;
        case "schema:brand":
          node.brand = { "@type": "Brand", name: f.value };
          break;
        case "schema:countryOfOrigin":
          node.countryOfOrigin = { "@type": "Country", name: f.value };
          break;
        case "schema:material":
        case "schema:color":
        case "schema:size":
        case "schema:model":
          node[f.key.slice(7)] = f.value;
          break;
        case "gs1:gtin":
          node.gtin = f.value;
          break;
        default:
          (node.additionalProperty as unknown[]).push({
            "@type": "PropertyValue",
            propertyID: f.key,
            name: FACT_KEYS[f.key]?.description ?? f.key,
            value: f.value,
            ...(f.unit ? { unitCode: f.unit } : {}),
          });
      }
    }
    if (s.price) {
      node.offers = {
        "@type": "Offer",
        price: Number(s.price.priceUsd).toFixed(2),
        priceCurrency: "USD",
        availability: "https://schema.org/InStock",
        seller: { "@type": "Organization", name: "Maollar" },
      };
    }
    return node;
  };
  const base = { "@context": "https://schema.org", name: p.title, description: p.description, category: p.category, image: images };
  if (p.skus.length === 1) return { ...base, ...variant(p.skus[0]!), name: p.title };
  return { ...base, "@type": "ProductGroup", productGroupID: p.productId, variesBy: [...new Set(p.skus.flatMap((s) => Object.keys(s.attributes)))], hasVariant: p.skus.map(variant) };
}
