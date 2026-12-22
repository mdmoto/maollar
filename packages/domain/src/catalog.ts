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

// ---------- 搜索 ----------

/**
 * 同义词：每组里的词互相算作匹配（权重低于原词）。只放买家常用、不会误伤的词；
 * 英语复数另外按规则处理（socks → sock）。新增品类时在这里补。
 */
const SYNONYMS: string[][] = [
  ["bottle", "flask", "thermos", "tumbler"],
  ["cup", "mug", "tumbler"],
  ["bag", "tote", "shopper", "handbag"],
  ["apron", "pinafore"],
  ["sock", "hosiery"],
  ["bowl", "dish"],
  ["pillow", "cushion"],
  ["blanket", "throw"],
  ["towel", "washcloth"],
  ["tshirt", "t-shirt", "tee"],
  ["kitchen", "cookware", "kitchenware"],
  ["clothing", "clothes", "apparel", "fashion"],
  ["保温杯", "水杯", "杯子", "水壶", "保温瓶"],
  ["包", "袋", "托特包", "手提袋"],
  ["袜", "袜子"],
  ["碗", "餐具"],
  ["围裙", "工作服"],
  ["ขวด", "กระติก", "แก้วน้ำ"],
  ["กระเป๋า", "ถุงผ้า"],
  ["قارورة", "زجاجة", "ترمس"],
  ["حقيبة", "شنطة"],
];
const SYN = new Map<string, string[]>();
for (const group of SYNONYMS) for (const w of group) SYN.set(w, [...new Set([...(SYN.get(w) ?? []), ...group.filter((x) => x !== w)])]);

/** 英语的简单词干：bottles → bottle, boxes → box, socks → sock（只处理 4 个字母以上的拉丁词） */
function stem(w: string): string | null {
  if (!/^[a-z]{4,}$/.test(w)) return null;
  if (/(ses|xes|zes|ches|shes)$/.test(w)) return w.slice(0, -2);
  if (/ies$/.test(w)) return `${w.slice(0, -3)}y`;
  if (/[^s]s$/.test(w)) return w.slice(0, -1);
  return null;
}

/** LIKE 的通配符转义（默认转义符是反斜杠） */
const likeEscape = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);

export type PreparedQuery = {
  /** 整句，小写，压缩空白 */
  phrase: string;
  /** 每个词一组："原词|词干|同义词…"，第一个是原词 */
  groups: string[];
  /** 预筛选用的 LIKE 模式：所有候选词 */
  patterns: string[];
  /** 做模糊比较的词（4 个字符以上，太短的词模糊匹配误伤太多） */
  fuzzy: string[];
};

export function prepareQuery(raw: string): PreparedQuery | null {
  const phrase = raw.normalize("NFKC").toLowerCase().replace(/[|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);
  if (!phrase) return null;
  const words = [...new Set(phrase.split(/[\s,.;:!?/()\[\]{}"'“”‘’，。、；：！？（）《》—–-]+/).filter(Boolean))].slice(0, 8);
  if (!words.length) words.push(phrase);
  const groups = words.map((w) => {
    const alts = [w];
    const st = stem(w);
    if (st) alts.push(st);
    for (const x of [w, st]) if (x) for (const y of SYN.get(x) ?? []) alts.push(y);
    return [...new Set(alts)].join("|");
  });
  const all = [...new Set([phrase, ...groups.flatMap((g) => g.split("|"))])];
  return {
    phrase,
    groups,
    patterns: all.map((w) => `%${likeEscape(w)}%`),
    fuzzy: all.filter((w) => [...w].length >= 4),
  };
}

const SEARCH_TEXT = "maollar_search_title(p.title)";
const BODY_TEXT = "maollar_search_body(p.title, p.category, p.description)";
const COLUMNS = `p.id, p.title, p.category, p.media, p.supplier_id, sp.company_name, sp.company_name_en, sp.province, sp.city,
            (SELECT min((s.price->>'priceUsd')::numeric) FROM skus_view s WHERE s.product_id = p.id) AS from_price,
            (SELECT count(*) FROM skus_view s WHERE s.product_id = p.id) AS sku_count,
            (SELECT jsonb_build_array(f.width, f.height) FROM files f
              WHERE f.sha256 = (SELECT m->>'sha256' FROM jsonb_array_elements(p.media) AS m WHERE m->>'role' = 'image' LIMIT 1)) AS image_dims`;

/**
 * 按相关度打分的候选（已排序）。权重：
 * 标题以整句开头 4 / 标题包含整句 3 / 描述包含整句 1.5；整句与标题的模糊相似度 ×2，与全文 ×1；
 * 每个词命中原词 +2/词数，只命中同义词或词干 +1/词数。
 * strict：要求整句命中，或者每个词（含同义词、模糊）都命中；否则只要命中任意一个词。
 */
async function rankProducts(
  db: Sql,
  pq: PreparedQuery,
  opts: { category?: string | undefined; strict: boolean; offset: number; limit: number; excludeIds?: string[] },
) {
  const params: unknown[] = [pq.phrase, pq.groups, pq.patterns, pq.fuzzy];
  const where = ["p.status = 'approved'", `(${BODY_TEXT} LIKE ANY ($3::text[]) OR ${BODY_TEXT} %> ANY ($4::text[]))`];
  if (opts.category) {
    params.push(opts.category, `${opts.category}.%`);
    where.push(`(p.category = $${params.length - 1} OR p.category LIKE $${params.length})`);
  }
  if (opts.excludeIds?.length) {
    params.push(opts.excludeIds);
    where.push(`p.id <> ALL ($${params.length}::text[])`);
  }
  params.push(`${likeEscape(pq.phrase)}%`, `%${likeEscape(pq.phrase)}%`);
  const prefix = `$${params.length - 1}`;
  const any = `$${params.length}`;
  params.push(opts.offset, opts.limit);
  const { rows } = await db.query<Record<string, unknown>>(
    `WITH cand AS (
       SELECT p.id, p.approved_at, ${SEARCH_TEXT} AS st, ${BODY_TEXT} AS sb
         FROM products_view p WHERE ${where.join(" AND ")}
     ), hits AS (
       SELECT c.id,
              count(*) FILTER (WHERE m.direct) AS direct,
              count(*) FILTER (WHERE m.anyalt) AS matched
         FROM cand c CROSS JOIN LATERAL unnest($2::text[]) AS g(grp)
         CROSS JOIN LATERAL (
           SELECT bool_or(x.i = 1 AND (c.sb LIKE '%' || replace(replace(replace(x.alt, '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'
                                       OR (char_length(x.alt) >= 4 AND x.alt <% c.sb))) AS direct,
                  bool_or(c.sb LIKE '%' || replace(replace(replace(x.alt, '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'
                          OR (char_length(x.alt) >= 4 AND x.alt <% c.sb)) AS anyalt
             FROM unnest(string_to_array(g.grp, '|')) WITH ORDINALITY AS x(alt, i)
         ) m
        GROUP BY c.id
     ), scored AS (
       SELECT c.id, c.approved_at, h.matched,
              (CASE WHEN c.st LIKE ${prefix} THEN 4 WHEN c.st LIKE ${any} THEN 3 WHEN c.sb LIKE ${any} THEN 1.5 ELSE 0 END)
              + 2 * word_similarity($1::text, c.st) + word_similarity($1::text, c.sb)
              + 2.0 * h.direct / cardinality($2::text[]) + 1.0 * (h.matched - h.direct) / cardinality($2::text[]) AS score,
              (c.sb LIKE ${any} OR (char_length($1::text) >= 4 AND $1::text <% c.sb)) AS phrase_hit
         FROM cand c JOIN hits h ON h.id = c.id
     )
     SELECT ${COLUMNS}, s.score
       FROM scored s JOIN products_view p ON p.id = s.id JOIN suppliers_view sp ON sp.id = p.supplier_id
      WHERE ${opts.strict ? "(s.phrase_hit OR s.matched = cardinality($2::text[]))" : "s.matched > 0"}
      ORDER BY s.score DESC, s.approved_at DESC NULLS LAST, p.id
      OFFSET $${params.length - 1} LIMIT $${params.length}`,
    params,
  );
  return rows;
}

function toItem(r: Record<string, unknown>, lang: string, mediaBaseUrl: string) {
  const media = parse(r.media) as { sha256: string; role: string }[];
  const dims = (r.image_dims ? parse(r.image_dims) : null) as [number | null, number | null] | null;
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
    image: image ? `${mediaBaseUrl}/${image.sha256}` : null,
    /** 图片宽高（像素），上传时记录；早期上传的图片没有，为 null */
    imageWidth: dims?.[0] ?? null,
    imageHeight: dims?.[1] ?? null,
  };
}
export type CatalogItem = ReturnType<typeof toItem>;

/** 同类目里和这些商品最像的其他商品（"相关商品"） */
async function similarTo(db: Sql, seedIds: string[], opts: { exclude: string[]; limit: number }) {
  if (!seedIds.length || opts.limit <= 0) return [];
  const { rows } = await db.query<Record<string, unknown>>(
    `WITH seed AS (
       SELECT p.category, split_part(p.category, '.', 1) || '.' || split_part(p.category, '.', 2) AS parent, maollar_search_title(p.title) AS st
         FROM products_view p WHERE p.id = ANY ($1::text[])
     ), scored AS (
       SELECT p.id,
              max((CASE WHEN p.category = s.category THEN 2 WHEN p.category LIKE s.parent || '%' THEN 1 ELSE 0 END)
                  + 2 * similarity(maollar_search_title(p.title), s.st)) AS score
         FROM products_view p CROSS JOIN seed s
        WHERE p.status = 'approved' AND p.id <> ALL ($2::text[])
          AND (p.category LIKE s.parent || '%' OR maollar_search_title(p.title) % s.st)
        GROUP BY p.id
     )
     SELECT ${COLUMNS}, sc.score
       FROM scored sc JOIN products_view p ON p.id = sc.id JOIN suppliers_view sp ON sp.id = p.supplier_id
      ORDER BY sc.score DESC, p.approved_at DESC NULLS LAST, p.id
      LIMIT $3`,
    [seedIds, opts.exclude, opts.limit],
  );
  return rows;
}

const OFFSET_CURSOR = /^~(\d{1,6})$/;

export async function searchProducts(
  db: Sql,
  input: { q?: string | undefined; category?: string | undefined; limit: number; after?: string | undefined },
  opts: CatalogOptions,
): Promise<{ items: CatalogItem[]; next: string | null; approximate?: boolean; related?: CatalogItem[] }> {
  const lang = opts.lang ?? "en";
  const pq = input.q ? prepareQuery(input.q) : null;

  // 有搜索词：按相关度排序，翻页用偏移量游标（~24）
  if (pq) {
    const offset = Number(OFFSET_CURSOR.exec(input.after ?? "")?.[1] ?? 0);
    let approximate = false;
    let rows = await rankProducts(db, pq, { category: input.category, strict: true, offset, limit: input.limit + 1 });
    // 第一页一个都没有完全命中：放宽为命中任意一个词（多词搜索里有一个词没有对应商品时）
    if (!rows.length && offset === 0 && pq.groups.length > 1) {
      rows = await rankProducts(db, pq, { category: input.category, strict: false, offset, limit: input.limit + 1 });
      approximate = rows.length > 0;
    }
    const page = rows.slice(0, input.limit);
    const hasMore = rows.length > input.limit;
    const items = page.map((r) => toItem(r, lang, opts.mediaBaseUrl));
    const out: { items: CatalogItem[]; next: string | null; approximate?: boolean; related?: CatalogItem[] } = {
      items,
      next: hasMore ? `~${offset + input.limit}` : null,
    };
    if (approximate) out.approximate = true;
    // 第一页一件都没搜到：记下这个词（只记词和语言），用来补同义词和选品
    if (offset === 0 && !items.length) {
      await db
        .query(
          `INSERT INTO search_misses (phrase, lang) VALUES ($1, $2)
           ON CONFLICT (phrase) DO UPDATE SET count = search_misses.count + 1, last_at = now()`,
          [pq.phrase, lang],
        )
        .catch(() => undefined);
    }
    // 结果不多时（第一页且没有下一页）补上相关商品：同类目里和前几个结果最像的
    if (offset === 0 && !hasMore && items.length < 12) {
      const seeds = items.slice(0, 3).map((i) => i.productId);
      const related = seeds.length
        ? await similarTo(db, seeds, { exclude: items.map((i) => i.productId), limit: 12 })
        : await fuzzyFallback(db, pq.phrase, 12);
      if (related.length) out.related = related.map((r) => toItem(r, lang, opts.mediaBaseUrl));
    }
    return out;
  }

  const params: unknown[] = [];
  const where = ["p.status = 'approved'"];
  if (input.category) {
    params.push(input.category, `${input.category}.%`);
    where.push(`(p.category = $${params.length - 1} OR p.category LIKE $${params.length})`);
  }
  if (input.after && !OFFSET_CURSOR.test(input.after)) {
    params.push(input.after);
    where.push(`p.id > $${params.length}`);
  }
  params.push(input.limit + 1);
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT ${COLUMNS}
       FROM products_view p JOIN suppliers_view sp ON sp.id = p.supplier_id
      WHERE ${where.join(" AND ")} ORDER BY p.id LIMIT $${params.length}`,
    params,
  );
  const page = rows.slice(0, input.limit);
  return {
    items: page.map((r) => toItem(r, lang, opts.mediaBaseUrl)),
    next: rows.length > input.limit ? String(page[page.length - 1]!.id) : null,
  };
}

/** 什么都没找到时，按标题的整体相似度找最接近的几件（"你是不是要找"） */
async function fuzzyFallback(db: Sql, phrase: string, limit: number) {
  if ([...phrase].length < 3) return [];
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT ${COLUMNS}, word_similarity($1::text, maollar_search_title(p.title)) AS score
       FROM products_view p JOIN suppliers_view sp ON sp.id = p.supplier_id
      WHERE p.status = 'approved' AND word_similarity($1::text, maollar_search_title(p.title)) >= 0.3
      ORDER BY score DESC, p.id LIMIT $2`,
    [phrase, limit],
  );
  return rows;
}

/** 商品详情页的"相关商品" */
export async function relatedProducts(db: Sql, input: { productId: string; limit: number }, opts: CatalogOptions) {
  const rows = await similarTo(db, [input.productId], { exclude: [input.productId], limit: input.limit });
  return { items: rows.map((r) => toItem(r, opts.lang ?? "en", opts.mediaBaseUrl)) };
}

/** 商品名去掉规格部分："… — Indigo" / "…，靛蓝" → 同一款商品只给一条建议 */
export function baseTitle(title: string): string {
  const dash = title.split(/\s+[—–]\s+/)[0]!;
  if (dash !== title) return dash.trim();
  const zh = title.split("，")[0]!;
  return zh.trim();
}

/**
 * 搜索框的自动补全：按相关度取候选，用买家语言的商品名（去掉颜色、件数等规格）去重。
 * 拼错也能给出建议，相当于"你是不是要找"。
 */
export async function suggestSearch(db: Sql, input: { q: string; limit: number }, opts: CatalogOptions) {
  const lang = opts.lang ?? "en";
  const pq = prepareQuery(input.q);
  if (!pq) return { suggestions: [] };
  let rows = await rankProducts(db, pq, { strict: true, offset: 0, limit: 40 });
  if (!rows.length) rows = await rankProducts(db, pq, { strict: false, offset: 0, limit: 40 });
  if (!rows.length) rows = await fuzzyFallback(db, pq.phrase, 20);
  const seen = new Map<string, { text: string; count: number; productId: string; category: string }>();
  for (const r of rows) {
    const text = baseTitle(pick(parse(r.title), lang));
    const key = text.toLowerCase();
    const hit = seen.get(key);
    if (hit) hit.count++;
    else seen.set(key, { text, count: 1, productId: String(r.id), category: String(r.category) });
  }
  return { suggestions: [...seen.values()].slice(0, input.limit) };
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
        seller: { "@type": "Organization", name: "MaoMall" },
      };
    }
    return node;
  };
  const base = { "@context": "https://schema.org", name: p.title, description: p.description, category: p.category, image: images };
  if (p.skus.length === 1) return { ...base, ...variant(p.skus[0]!), name: p.title };
  return { ...base, "@type": "ProductGroup", productGroupID: p.productId, variesBy: [...new Set(p.skus.flatMap((s) => Object.keys(s.attributes)))], hasVariant: p.skus.map(variant) };
}
