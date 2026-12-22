import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import type { Actor, Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { beforeEach, describe, expect, it } from "vitest";
import {
  domainKernel,
  productCommands,
  runIntake,
  supplierCommands,
  type DomainError,
  type ExtractionRequest,
  type ListingExtractor,
} from "../src/index.js";

let db: PGlite & Db;
const fx = async (c: string) => (c === "CNY" ? { usdRate: "0.13812345", source: "test", at: "2026-12-03T00:00:00.000Z" } : null);
const files = new Map<string, Uint8Array>([["sha256/" + "c".repeat(64), new TextEncoder().encode("JPEG…")]]);
const load = async (k: string) => files.get(k)!;
const products = productCommands(domainKernel, fx);

beforeEach(async () => {
  const pg = new PGlite({ extensions: { pg_trgm } });
  for (const s of loadMigrationStatements()) await pg.exec(s);
  db = pg as PGlite & Db;
});

/** 假模型：记录收到的请求，返回固定结果 */
function fakeModel(result: unknown) {
  const calls: ExtractionRequest[] = [];
  const extractor: ListingExtractor = {
    async extract(req) {
      calls.push(req);
      return result as never;
    },
  };
  return { extractor, calls };
}

const listing = {
  model: { provider: "fake", name: "fake-vision-1" },
  title: { zh: "不锈钢保温杯 500ml", en: "Stainless Steel Vacuum Bottle 500 ml", th: "กระติกน้ำสุญญากาศ 500 มล.", ar: "قارورة فراغ 500 مل" },
  category: "home.kitchen.drinkware",
  description: { zh: "双层真空。", en: "Double-wall vacuum.", th: "สุญญากาศสองชั้น", ar: "عزل مزدوج" },
  skus: [
    {
      attributes: { color: "silver" },
      facts: [
        { key: "schema:material", value: "304 stainless steel", confidence: 95 },
        { key: "x:packageWeight", value: "0.42", unit: "KGM", confidence: 70 },
        { key: "schema:countryOfOrigin", value: "CN", confidence: 99 },
      ],
      cost: { currency: "CNY", amount: "72.50", moq: 100, leadTimeDays: 7 },
    },
  ],
  warnings: ["package weight estimated from similar products"],
};

async function setup() {
  const suppliers = supplierCommands(domainKernel);
  const { supplierId } = await suppliers.invite(db, { kind: "partner", id: "p" }, { email: "boss@factory.test" });
  const boss: Actor = { kind: "supplier", id: supplierId };
  await suppliers.join(db, boss, { supplierId });
  const intakeAgent: Actor = { kind: "agent", id: "agt_maollar_intake", mandateId: "mdt_x", onBehalfOf: `supplier:${supplierId}` };
  const { productId } = await products.draft(db, boss, { supplierId, title: { zh: "保温杯" }, category: "home", description: { zh: "待整理" } });
  return { supplierId, boss, intakeAgent, productId };
}

describe("material intake", () => {
  it("turns raw material into a structured, multilingual draft marked as AI-inferred", async () => {
    const { boss, intakeAgent, productId } = await setup();
    await products.addSource(db, boss, { productId, kind: "text", sha256: "b".repeat(64), text: "保温杯 304不锈钢 出厂价72.5 起订100 7天发货" });
    await products.addMedia(db, boss, { productId, sha256: "c".repeat(64), mime: "image/jpeg", bytes: 5, role: "image", storageKey: "sha256/" + "c".repeat(64) });

    const model = fakeModel(listing);
    const r = await runIntake(db, domainKernel, { extractor: model.extractor, fx, load }, intakeAgent, productId);
    expect(r.warnings).toEqual(["package weight estimated from similar products"]);

    // 模型拿到了全部素材、四种语言要求和必需事实
    const req = model.calls[0]!;
    expect(req.materials.map((m) => m.kind)).toEqual(["text", "file"]);
    expect(req.languages).toEqual(["en", "th", "ar", "zh"]);
    expect(req.requiredFacts).toEqual(["x:packageWeight", "schema:countryOfOrigin"]);
    const file = req.materials[1]!;
    expect(file.kind === "file" && new TextDecoder().decode(await file.load())).toBe("JPEG…");

    const sku = (await db.query<Record<string, any>>("SELECT * FROM skus_view")).rows[0]!;
    expect(sku.facts.every((f: any) => f.provenance === "ai_inferred")).toBe(true);
    expect(sku.cost.costUsd).toBe("10.01395013");
    const p = (await db.query<Record<string, any>>("SELECT * FROM products_view WHERE id = $1", [productId])).rows[0]!;
    expect(p.title.th).toBe("กระติกน้ำสุญญากาศ 500 มล.");

    const audit = (await db.query<Record<string, any>>("SELECT public, actor FROM events WHERE type = 'IntakeCompleted'")).rows[0]!;
    expect(audit.public).toMatchObject({ provider: "fake", model: "fake-vision-1", materials: ["c".repeat(64)] });
    expect(audit.actor.mandateId).toBe("mdt_x");

    // 只差商家确认
    const preview = await products.attestationPreview(db, boss, productId);
    expect(preview.missing).toEqual([]);
  });

  it("updates the same variant when run again instead of duplicating it", async () => {
    const { boss, intakeAgent, productId } = await setup();
    await products.addSource(db, boss, { productId, kind: "text", sha256: "b".repeat(64), text: "保温杯" });
    await runIntake(db, domainKernel, { extractor: fakeModel(listing).extractor, fx, load }, intakeAgent, productId);
    await runIntake(db, domainKernel, { extractor: fakeModel(listing).extractor, fx, load }, intakeAgent, productId);
    expect((await db.query("SELECT id FROM skus_view")).rows).toHaveLength(1);
  });

  it("rejects malformed model output and never writes it", async () => {
    const { boss, intakeAgent, productId } = await setup();
    await products.addSource(db, boss, { productId, kind: "text", sha256: "b".repeat(64), text: "保温杯" });
    const bad = { ...listing, skus: [{ attributes: {}, facts: [{ key: "schema:weight", value: "1" }] }] }; // 缺单位
    const before = (await db.query("SELECT count(*)::int AS n FROM events")).rows[0];
    await expect(runIntake(db, domainKernel, { extractor: fakeModel(bad).extractor, fx, load }, intakeAgent, productId)).rejects.toSatisfy(
      (e) => (e as DomainError).code === "INCOMPLETE" && JSON.stringify((e as DomainError).detail).includes("schema:weight needs a unit"),
    );
    // 在写入任何东西之前就被拦下
    expect((await db.query("SELECT count(*)::int AS n FROM events")).rows[0]).toEqual(before);
  });

  it("refuses to run for an agent acting for another supplier", async () => {
    const { productId } = await setup();
    const stranger: Actor = { kind: "agent", id: "agt_x", mandateId: "m", onBehalfOf: "supplier:sup_other" };
    await expect(runIntake(db, domainKernel, { extractor: fakeModel(listing).extractor, fx, load }, stranger, productId)).rejects.toSatisfy(
      (e) => (e as DomainError).code === "FORBIDDEN",
    );
  });
});
