import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import type { Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { beforeAll, describe, expect, it } from "vitest";
import { baseTitle, prepareQuery, relatedProducts, searchProducts, suggestSearch } from "../src/index.js";

/** 搜索只读投影表，这里直接写入目录数据，不走上架流程 */
let db: PGlite & Db;
const opts = { mediaBaseUrl: "m", lang: "en" };

const CATALOG: [string, string, Record<string, string>, string][] = [
  ["p01", "home.kitchen.drinkware", { en: "Vacuum-insulated bottle, 500 ml — Indigo", zh: "真空保温杯 500 毫升，靛蓝", th: "ขวดสุญญากาศเก็บอุณหภูมิ 500 มล. — คราม" }, "Double-wall 304 stainless steel."],
  ["p02", "home.kitchen.drinkware", { en: "Vacuum-insulated bottle, 500 ml — Red", zh: "真空保温杯 500 毫升，红", th: "ขวดสุญญากาศเก็บอุณหภูมิ 500 มล. — แดง" }, "Double-wall 304 stainless steel."],
  ["p03", "home.kitchen.drinkware", { en: "Ceramic coffee mug, 350 ml — White", zh: "陶瓷咖啡杯 350 毫升，白" }, "Glazed stoneware."],
  ["p04", "home.kitchen.tableware", { en: "Rice bowls, set of 3 — Light", zh: "饭碗 三只装，浅色" }, "Porcelain, dishwasher safe."],
  ["p05", "home.textiles.aprons", { en: "Linen work apron with pockets — Red, pack of 2", zh: "亚麻工作围裙 带口袋，红，2 件装" }, "Stonewashed linen."],
  ["p06", "fashion.socks", { en: "Merino wool socks, 2 pairs — Rose", zh: "美利奴羊毛袜 两双装，玫瑰粉" }, "70% merino wool."],
  ["p07", "fashion.bags", { en: "Linen tote bag — Classic, pack of 2", zh: "亚麻托特包，经典，2 件装" }, "Heavy linen-cotton canvas."],
];

beforeAll(async () => {
  const pg = new PGlite({ extensions: { pg_trgm } });
  for (const s of loadMigrationStatements()) await pg.exec(s);
  db = pg as PGlite & Db;
  await db.query(
    "INSERT INTO suppliers_view (id, status, company_name, company_name_en, province, city, version, updated_seq) VALUES ('s1', 'approved', '示例工厂', 'Example Factory', '浙江', '义乌', 1, 1)",
  );
  for (const [id, category, title, description] of CATALOG) {
    await db.query(
      `INSERT INTO products_view (id, supplier_id, status, title, category, description, version, updated_seq, approved_at)
       VALUES ($1, 's1', 'approved', $2, $3, $4, 1, 1, now())`,
      [id, JSON.stringify(title), category, JSON.stringify({ en: description })],
    );
  }
  // 没上架的不该被搜到
  await db.query(
    `INSERT INTO products_view (id, supplier_id, status, title, category, description, version, updated_seq)
     VALUES ('p99', 's1', 'draft', '{"en":"Vacuum bottle draft"}', 'home.kitchen.drinkware', '{"en":"x"}', 1, 1)`,
  );
});

const ids = (r: { items: { productId: string }[] }) => r.items.map((i) => i.productId);

describe("catalog search", () => {
  it("matches part of a word, ranks title hits first and never shows unlisted products", async () => {
    const r = await searchProducts(db, { q: "vacu", limit: 10 }, opts);
    expect(ids(r).sort()).toEqual(["p01", "p02"]);
    expect(ids(r)).not.toContain("p99");
  });

  it("tolerates typos", async () => {
    expect(ids(await searchProducts(db, { q: "botle", limit: 10 }, opts)).slice(0, 2).sort()).toEqual(["p01", "p02"]);
    expect(ids(await searchProducts(db, { q: "merrino sokcs", limit: 10 }, opts))[0]).toBe("p06");
  });

  it("uses synonyms and plural forms, ranking the exact word above a synonym", async () => {
    const r = await searchProducts(db, { q: "cup", limit: 10 }, opts);
    // "cup" 的同义词有 mug、tumbler；咖啡杯（mug）应该在里面
    expect(ids(r)).toContain("p03");
    expect(ids(await searchProducts(db, { q: "bowl", limit: 10 }, opts))[0]).toBe("p04");
    expect(ids(await searchProducts(db, { q: "bags", limit: 10 }, opts))[0]).toBe("p07");
  });

  it("searches every language, whatever the page language", async () => {
    expect(ids(await searchProducts(db, { q: "保温", limit: 10 }, opts)).sort()).toEqual(["p01", "p02"]);
    expect(ids(await searchProducts(db, { q: "ขวด", limit: 10 }, opts)).sort()).toEqual(["p01", "p02"]);
    const zh = await searchProducts(db, { q: "围裙", limit: 10 }, { mediaBaseUrl: "m", lang: "zh" });
    expect(zh.items[0]).toMatchObject({ productId: "p05", title: "亚麻工作围裙 带口袋，红，2 件装" });
  });

  it("needs every word for a full match, and falls back to partial matches when nothing has them all", async () => {
    const red = await searchProducts(db, { q: "red bottle", limit: 10 }, opts);
    expect(ids(red)[0]).toBe("p02");
    expect(red.approximate).toBeUndefined();
    const partial = await searchProducts(db, { q: "linen spaceship", limit: 10 }, opts);
    expect(partial.approximate).toBe(true);
    expect(ids(partial).sort()).toEqual(["p05", "p07"]);
  });

  it("adds related products when there are few results", async () => {
    const r = await searchProducts(db, { q: "coffee mug", limit: 10 }, opts);
    expect(ids(r)).toEqual(["p03"]);
    // 同类目（drinkware）的保温杯排在前面
    expect(r.related?.slice(0, 2).map((i) => i.productId).sort()).toEqual(["p01", "p02"]);
  });

  it("pages through ranked results with an offset cursor", async () => {
    const first = await searchProducts(db, { q: "linen", limit: 1 }, opts);
    expect(first.next).toBe("~1");
    const second = await searchProducts(db, { q: "linen", limit: 1, after: first.next! }, opts);
    expect([...ids(first), ...ids(second)].sort()).toEqual(["p05", "p07"]);
    expect(second.next).toBeNull();
  });

  it("records searches that find nothing, without who searched", async () => {
    await searchProducts(db, { q: "Kayak paddle", limit: 10 }, opts);
    await searchProducts(db, { q: "kayak  paddle", limit: 10 }, opts);
    await searchProducts(db, { q: "bottle", limit: 10 }, opts);
    const { rows } = await db.query<{ phrase: string; count: number }>("SELECT phrase, count FROM search_misses ORDER BY phrase");
    expect(rows).toEqual([{ phrase: "kayak paddle", count: 2 }]);
  });

  it("treats LIKE wildcards in the query as plain text", async () => {
    // 只有袜子的描述里真有 "%"（70% merino wool）
    expect(ids(await searchProducts(db, { q: "%", limit: 10 }, opts))).toEqual(["p06"]);
    expect((await searchProducts(db, { q: "_", limit: 10 }, opts)).items).toEqual([]);
  });
});

describe("search suggestions and related products", () => {
  it("completes what was typed with one entry per product name, typos included", async () => {
    const s = await suggestSearch(db, { q: "vac", limit: 8 }, opts);
    expect(s.suggestions[0]).toMatchObject({ text: "Vacuum-insulated bottle, 500 ml", count: 2 });
    const typo = await suggestSearch(db, { q: "aprn", limit: 8 }, opts);
    expect(typo.suggestions.map((x) => x.text)).toContain("Linen work apron with pockets");
    const zh = await suggestSearch(db, { q: "羊毛", limit: 8 }, { mediaBaseUrl: "m", lang: "zh" });
    expect(zh.suggestions[0]?.text).toBe("美利奴羊毛袜 两双装");
  });

  it("lists the same category first on a product page", async () => {
    const r = await relatedProducts(db, { productId: "p01", limit: 3 }, opts);
    expect(ids(r)[0]).toBe("p02");
    expect(ids(r)).not.toContain("p01");
    expect(ids(r)).toContain("p03");
  });

  it("strips the variant part of a title", () => {
    expect(baseTitle("Vacuum-insulated bottle, 500 ml — Indigo")).toBe("Vacuum-insulated bottle, 500 ml");
    expect(baseTitle("真空保温杯 500 毫升，靛蓝")).toBe("真空保温杯 500 毫升");
    expect(prepareQuery("  Socks ")?.groups[0]).toBe("socks|sock|hosiery");
  });
});
