import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { verifyLog, type Actor, type Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { beforeEach, describe, expect, it } from "vitest";
import {
  domainKernel,
  getCatalogProduct,
  productCommands,
  searchProducts,
  supplierCommands,
  VIEWS,
  type DomainError,
} from "../src/index.js";

let db: PGlite & Db;
const fx = async (c: string) => (c === "CNY" ? { usdRate: "0.13812345", source: "test", at: "2026-12-03T00:00:00.000Z" } : null);
const suppliers = supplierCommands(domainKernel);
const products = productCommands(domainKernel, fx);

const partner: Actor = { kind: "partner", id: "partner-1" };
const admin: Actor = { kind: "admin", id: "adam" };
const human = (id: string): Actor => ({ kind: "supplier", id });
const ai = (id: string): Actor => ({ kind: "agent", id: "maollar-intake", onBehalfOf: `supplier:${id}`, mandateId: "mdt_test" });
const hash = (c: string) => c.repeat(64).slice(0, 64);

async function rejects(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toSatisfy((e) => (e as DomainError).code === code);
}

beforeEach(async () => {
  const pg = new PGlite({ extensions: { pg_trgm } });
  for (const s of loadMigrationStatements()) await pg.exec(s);
  db = pg as PGlite & Db;
});

async function approvedSupplier() {
  const { supplierId } = await suppliers.invite(db, partner, { email: "boss@factory.example" });
  await suppliers.join(db, human(supplierId), { supplierId });
  // AI 根据营业执照照片填写
  await suppliers.updateProfile(db, ai(supplierId), {
    supplierId,
    companyName: "义乌示例日用品有限公司",
    companyNameEn: "Yiwu Example Housewares Co., Ltd.",
    province: "浙江",
    city: "义乌",
    categories: ["home.kitchen"],
    contact: { name: "王经理", phone: "+86 138 0000 0000" },
  });
  await suppliers.addDocument(db, ai(supplierId), { supplierId, docType: "business_license", sha256: hash("a"), mime: "image/jpeg", bytes: 120000, storageKey: "private/a.jpg" });
  const preview = await suppliers.attestationPreview(db, human(supplierId), supplierId);
  await suppliers.attest(db, human(supplierId), { supplierId, contentHash: preview.contentHash });
  await suppliers.review(db, admin, { supplierId, decision: "approve" });
  return supplierId;
}

async function listedProduct(supplierId: string) {
  const bot = ai(supplierId);
  const { productId } = await products.draft(db, bot, {
    supplierId,
    title: { zh: "不锈钢保温杯 500ml", en: "Stainless Steel Vacuum Bottle 500 ml" },
    category: "home.kitchen.drinkware",
    description: { zh: "双层真空，保温 12 小时。", en: "Double-wall vacuum insulation keeps drinks hot for 12 hours." },
  });
  await products.addSource(db, bot, { productId, kind: "text", sha256: hash("b"), text: "500毫升保温杯，304不锈钢，出厂价72.5，起订100个，7天发货" });
  const original = await products.addMedia(db, human(supplierId), { productId, sha256: hash("c"), mime: "image/jpeg", bytes: 300000, role: "image", storageKey: "private/c.jpg" });
  await products.addMedia(db, bot, { productId, sha256: hash("d"), mime: "image/webp", bytes: 90000, role: "image", storageKey: "private/d.webp", derivedFrom: hash("c"), edit: "background removed" });
  const { skuId } = await products.declareSku(db, bot, {
    productId,
    attributes: { color: "silver" },
    facts: [
      { key: "schema:material", value: "304 stainless steel" },
      { key: "gs1:netContent", value: "500", unit: "MLT" },
      { key: "x:packageWeight", value: "0.42", unit: "KGM" },
      { key: "schema:countryOfOrigin", value: "CN" },
    ],
    mediaIds: [original.mediaId],
  });
  await products.recordCost(db, bot, { productId, skuId, currency: "CNY", amount: "72.50", moq: 100, leadTimeDays: 7 });
  await products.attachEvidence(db, human(supplierId), { productId, skuId, kind: "test_report", factKeys: ["schema:material"], sha256: hash("e"), mime: "application/pdf", bytes: 50000, storageKey: "private/e.pdf" });
  const preview = await products.attestationPreview(db, human(supplierId), productId);
  expect(preview.missing).toEqual([]);
  await products.attest(db, human(supplierId), { productId, contentHash: preview.contentHash });
  const review = await products.review(db, admin, { productId, decision: "approve" });
  return { productId, skuId, review };
}

const view = async (table: string, id: string) => (await db.query<Record<string, any>>(`SELECT * FROM ${table} WHERE id = $1`, [id])).rows[0]!;

describe("supplier onboarding", () => {
  it("lets AI fill in the profile while only the human supplier can attest", async () => {
    const { supplierId } = await suppliers.invite(db, partner, { email: "boss@factory.example" });
    await suppliers.join(db, human(supplierId), { supplierId });
    await suppliers.updateProfile(db, ai(supplierId), { supplierId, companyName: "示例公司", province: "浙江", city: "义乌", categories: [] });
    let preview = await suppliers.attestationPreview(db, ai(supplierId), supplierId);
    expect(preview.missing).toEqual(["business_license"]);
    await suppliers.addDocument(db, ai(supplierId), { supplierId, docType: "business_license", sha256: hash("a"), mime: "image/jpeg", bytes: 1, storageKey: "k" });
    preview = await suppliers.attestationPreview(db, ai(supplierId), supplierId);

    await rejects(suppliers.attest(db, ai(supplierId), { supplierId, contentHash: preview.contentHash }), "HUMAN_ATTESTATION_REQUIRED");
    await rejects(suppliers.attest(db, human(supplierId), { supplierId, contentHash: hash("0") }), "CONTENT_CHANGED");
    expect((await view("suppliers_view", supplierId)).provenance).toEqual({ companyName: "ai_inferred", province: "ai_inferred", city: "ai_inferred", categories: "ai_inferred" });

    await suppliers.attest(db, human(supplierId), { supplierId, contentHash: preview.contentHash });
    const v = await view("suppliers_view", supplierId);
    expect(v.status).toBe("submitted");
    expect(v.provenance.companyName).toBe("supplier_declared");
    await suppliers.review(db, admin, { supplierId, decision: "approve" });
    expect((await view("suppliers_view", supplierId)).status).toBe("approved");
  });

  it("keeps contact details out of the public log and locks key fields after approval", async () => {
    const supplierId = await approvedSupplier();
    const { rows } = await db.query<{ public: unknown }>("SELECT public FROM events");
    expect(JSON.stringify(rows)).not.toMatch(/138 0000|boss@factory/);
    expect((await db.query("SELECT contact FROM supplier_contacts WHERE supplier_id = $1", [supplierId])).rows).toHaveLength(1);
    await rejects(
      suppliers.updateProfile(db, ai(supplierId), { supplierId, companyName: "另一家公司", province: "浙江", city: "义乌", categories: [] }),
      "FIELD_LOCKED",
    );
  });

  it("does not let one supplier's agent act for another", async () => {
    const a = await approvedSupplier();
    const b = await approvedSupplier();
    await rejects(products.draft(db, ai(a), { supplierId: b, title: { zh: "x" }, category: "home", description: { zh: "x" } }), "FORBIDDEN");
  });
});

describe("AI-native product listing", () => {
  it("goes from raw material to a zero-profit catalog listing with one human confirmation", async () => {
    const supplierId = await approvedSupplier();
    const { productId, review } = await listedProduct(supplierId);
    // 72.50 CNY × 0.13812345 = 10.01395013 USD；售价 = 成本 / (1 − 2.9% − 10% − 5%)，向上取整到分
    expect(review.prices).toEqual([{ skuId: expect.any(String), priceUsd: "12.20000000", version: 1 }]);

    const found = await searchProducts(db, { q: "vacuum", limit: 10 }, { mediaBaseUrl: "https://media.example" });
    expect(found.items).toEqual([
      expect.objectContaining({ productId, title: "Stainless Steel Vacuum Bottle 500 ml", fromPriceUsd: "12.20", skuCount: 1 }),
    ]);
    const zh = await searchProducts(db, { q: "保温杯", category: "home.kitchen", limit: 10 }, { mediaBaseUrl: "m", lang: "zh" });
    expect(zh.items[0]?.title).toBe("不锈钢保温杯 500ml");

    const detail = await getCatalogProduct(db, productId, { mediaBaseUrl: "https://media.example" });
    expect(detail.skus[0]!.price).toMatchObject({ priceUsd: "12.20000000", costUsd: "10.01395013", platformProfitUsd: "0.00000000", tier: 1 });
    expect(detail.skus[0]!.facts.find((f) => f.key === "schema:material")).toMatchObject({ provenance: "supplier_declared" });
    expect(detail.media.find((m) => m.derivedFrom)).toMatchObject({ derivedFrom: hash("c"), provenance: "supplier_declared" });
    // 规格自己的图片：买家选规格时切换
    const own = detail.skus[0]!.mediaIds;
    expect(own).toHaveLength(1);
    expect(detail.media.some((m) => m.mediaId === own[0])).toBe(true);
    expect((detail.jsonLd as { image: string[] }).image).toEqual(detail.media.filter((m) => own.includes(m.mediaId)).map((m) => m.url));
    expect(detail.jsonLd).toMatchObject({
      "@context": "https://schema.org",
      "@type": "Product",
      material: "304 stainless steel",
      countryOfOrigin: { "@type": "Country", name: "CN" },
      offers: { "@type": "Offer", price: "12.20", priceCurrency: "USD" },
    });
  });

  it("requires every AI-edited image to trace back to an original", async () => {
    const supplierId = await approvedSupplier();
    const { productId } = await products.draft(db, ai(supplierId), { supplierId, title: { zh: "杯子" }, category: "home", description: { zh: "杯子" } });
    await rejects(
      products.addMedia(db, ai(supplierId), { productId, sha256: hash("f"), mime: "image/png", bytes: 1, role: "image", storageKey: "k" }),
      "INVALID_REFERENCE",
    );
    await rejects(
      products.addMedia(db, ai(supplierId), { productId, sha256: hash("f"), mime: "image/png", bytes: 1, role: "image", storageKey: "k", derivedFrom: hash("9") }),
      "INVALID_REFERENCE",
    );
  });

  it("lists what buyer-side AI still needs before the supplier can attest", async () => {
    const supplierId = await approvedSupplier();
    const { productId } = await products.draft(db, ai(supplierId), { supplierId, title: { zh: "杯子" }, category: "home", description: { zh: "杯子" } });
    const { skuId } = await products.declareSku(db, ai(supplierId), { productId, attributes: {}, facts: [{ key: "schema:material", value: "glass" }] });
    const preview = await products.attestationPreview(db, human(supplierId), productId);
    expect(preview.missing).toEqual(["image", `cost:${skuId}`, `fact:${skuId}:x:packageWeight`, `fact:${skuId}:schema:countryOfOrigin`]);
    await rejects(products.attest(db, human(supplierId), { productId, contentHash: preview.contentHash }), "INCOMPLETE");
  });

  it("takes a product off the catalog when it is edited after approval, until re-attested", async () => {
    const supplierId = await approvedSupplier();
    const { productId, skuId } = await listedProduct(supplierId);
    await products.recordCost(db, ai(supplierId), { productId, skuId, currency: "CNY", amount: "80.00", moq: 100, leadTimeDays: 7 });
    expect((await view("products_view", productId)).status).toBe("draft");
    expect((await searchProducts(db, { limit: 10 }, { mediaBaseUrl: "m" })).items).toEqual([]);

    const preview = await products.attestationPreview(db, human(supplierId), productId);
    await products.attest(db, human(supplierId), { productId, contentHash: preview.contentHash });
    const again = await products.review(db, admin, { productId, decision: "approve" });
    expect(again.prices[0]).toMatchObject({ version: 2, priceUsd: "13.46000000" });
  });

  it("rebuilds every view from the event log with identical results", async () => {
    const supplierId = await approvedSupplier();
    await listedProduct(supplierId);
    const snapshot = async () => {
      const out: Record<string, unknown> = {};
      for (const t of VIEWS) out[t] = (await db.query(`SELECT * FROM ${t} ORDER BY 1`)).rows;
      return JSON.stringify(out);
    };
    const before = await snapshot();
    await domainKernel.rebuildViews(db);
    expect(await snapshot()).toBe(before);
    expect((await verifyLog(db)).problems).toEqual([]);
  });

  it("rejects undeclared fields so personal data cannot leak into the public log", async () => {
    const supplierId = await approvedSupplier();
    await expect(
      domainKernel.commit(db, {
        streamType: "product",
        streamId: "prd_x",
        expectedVersion: 0,
        type: "ProductDrafted",
        public: { productId: "prd_x", supplierId, title: { zh: "x" }, category: "home", description: { zh: "x" }, ownerPhone: "138" },
        actor: human(supplierId),
      }),
    ).rejects.toThrow(/invalid ProductDrafted/);
  });
});

describe("daily repricing (owner decision 2026-12-03)", () => {
  it("publishes a new price version only when the rate or tier changes the price", async () => {
    let rate = "0.13812345";
    const supplierId = await approvedSupplier();
    const { productId, skuId } = await listedProduct(supplierId);
    const system: Actor = { kind: "system", id: "reprice" };
    const { repriceAll } = await import("../src/index.js");
    const fxNow = async () => ({ usdRate: rate, source: "airwallex", at: "2026-12-04T00:00:00.000Z" });

    expect((await repriceAll(db, domainKernel, fxNow, system)).published).toBe(0);
    rate = "0.14000000"; // 人民币升值
    const r = await repriceAll(db, domainKernel, fxNow, system);
    expect(r).toMatchObject({ products: 1, published: 1, failed: [] });
    const sku = await view("skus_view", skuId);
    // 72.50 × 0.14 = 10.15；10.15 / 0.821 = 12.363 → 12.37
    expect(sku.price).toMatchObject({ priceUsd: "12.37000000", costCurrency: "CNY", costAmount: "72.50", usdRate: "0.14000000", rateSource: "airwallex" });
    expect(sku.price_version).toBe(2);
    expect((await view("products_view", productId)).status).toBe("approved");
  });

  it("skips products whose currency has no rate instead of failing the whole run", async () => {
    const supplierId = await approvedSupplier();
    await listedProduct(supplierId);
    const { repriceAll } = await import("../src/index.js");
    const r = await repriceAll(db, domainKernel, async () => null, { kind: "system", id: "reprice" });
    expect(r.failed).toHaveLength(1);
  });
});

describe("delisting", () => {
  it("lets the supplier take a product off sale and put it back, but not undo a platform delisting", async () => {
    const supplierId = await approvedSupplier();
    const { productId } = await listedProduct(supplierId);
    const inCatalog = async () => (await searchProducts(db, { limit: 10 }, { mediaBaseUrl: "m" })).items.map((i) => i.productId);

    await products.delist(db, human(supplierId), { productId });
    expect(await inCatalog()).toEqual([]);
    expect((await view("products_view", productId)).status).toBe("delisted");
    await rejects(products.delist(db, human(supplierId), { productId }), "INVALID_STATE");

    await products.relist(db, ai(supplierId), { productId });
    expect(await inCatalog()).toEqual([productId]);
    // 重新上架发布了新的价格版本
    expect((await db.query<{ price_version: number }>("SELECT price_version FROM skus_view WHERE product_id = $1", [productId])).rows[0]!.price_version).toBe(2);

    await products.delist(db, admin, { productId, note: "preview data cleanup" });
    await rejects(products.relist(db, human(supplierId), { productId }), "FORBIDDEN");
    const other = await approvedSupplier();
    await rejects(products.delist(db, human(other), { productId }), "FORBIDDEN");
    await products.relist(db, admin, { productId });
    expect(await inCatalog()).toEqual([productId]);
  });
});
