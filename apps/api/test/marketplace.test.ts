import { PGlite } from "@electric-sql/pglite";
import type { Actor, Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { OPERATIONS } from "../src/operations/index.js";
import { testServices } from "./helpers.js";

/**
 * 端到端：商家只做两件事（丢素材、确认属实），其余全部由 AI 通过 MCP 工具完成。
 * 测试里用请求头模拟已认证的身份；正式的身份认证接入后替换。
 */
let db: PGlite & Db;
const app = createApp({
  version: "test",
  operations: OPERATIONS,
  db: () => db,
  services: () => testServices(),
  // 这里用请求头直接指定身份，专注测试业务流程；真实认证见 auth.test.ts
  authenticate: async (req) => {
    const h = req.headers.get("x-test-actor");
    if (!h) return null;
    const actor = JSON.parse(h) as Actor;
    return { actor, scopes: actor.kind === "agent" ? ["catalog.write"] : null, session: null };
  },
});

const h = (c: string) => c.repeat(64).slice(0, 64);
let n = 0;

async function rest(actor: Actor | null, op: string, input: Record<string, unknown>, method: "GET" | "POST" = "POST") {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (actor) headers["x-test-actor"] = JSON.stringify(actor);
  if (method === "POST") headers["Idempotency-Key"] = `k${++n}`;
  const url = method === "GET" ? `/v1/${op}?${new URLSearchParams(input as Record<string, string>)}` : `/v1/${op}`;
  const res = await app.request(url, { method, headers, ...(method === "POST" ? { body: JSON.stringify(input) } : {}) });
  return { status: res.status, body: (await res.json()) as any };
}

async function tool(actor: Actor | null, name: string, args: Record<string, unknown>) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (actor) headers["x-test-actor"] = JSON.stringify(actor);
  const res = await app.request("/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: { idempotencyKey: `t${n}`, ...args } } }),
  });
  const r = ((await res.json()) as any).result;
  if (r.isError) throw new Error(JSON.stringify(r.structuredContent));
  return r.structuredContent;
}

beforeAll(async () => {
  const pg = new PGlite();
  for (const s of loadMigrationStatements()) await pg.exec(s);
  db = pg as PGlite & Db;
});

describe("AI-native onboarding and listing over REST and MCP", () => {
  it("runs the whole flow with two human actions", async () => {
    const partner: Actor = { kind: "partner", id: "partner-1" };
    const admin: Actor = { kind: "admin", id: "adam" };
    const { supplierId } = (await rest(partner, "supplier.invite", { email: "boss@factory.example" })).body;
    const boss: Actor = { kind: "supplier", id: supplierId };
    const bot: Actor = { kind: "agent", id: "maollar-intake", onBehalfOf: `supplier:${supplierId}`, mandateId: "mdt_1" };
    expect((await rest(boss, "supplier.join", { supplierId })).status).toBe(200);

    // AI：读营业执照，填资料
    await tool(bot, "supplier.addDocument", { supplierId, docType: "business_license", sha256: h("a"), mime: "image/jpeg", bytes: 1000, storageKey: "k/a" });
    await tool(bot, "supplier.updateProfile", { supplierId, companyName: "义乌示例日用品有限公司", province: "浙江", city: "义乌", categories: ["home.kitchen"] });

    // 人：确认一次
    const sp = (await rest(boss, "supplier.attestationPreview", { supplierId }, "GET")).body;
    expect(sp.missing).toEqual([]);
    const agentAttest = await rest(bot, "supplier.attest", { supplierId, contentHash: sp.contentHash });
    expect(agentAttest.status).toBe(403);
    await rest(boss, "supplier.attest", { supplierId, contentHash: sp.contentHash });
    await rest(admin, "supplier.review", { supplierId, decision: "approve" });

    // 人：随手拍一张照片、说一句话；AI 完成其余全部
    const { productId } = await tool(bot, "product.draft", {
      supplierId,
      title: { zh: "不锈钢保温杯 500ml", en: "Stainless Steel Vacuum Bottle 500 ml", th: "กระติกน้ำสุญญากาศสแตนเลส 500 มล.", ar: "قارورة فراغ من الفولاذ المقاوم للصدأ 500 مل" },
      category: "home.kitchen.drinkware",
      description: { zh: "双层真空保温。", en: "Double-wall vacuum insulated." },
    });
    await tool(bot, "product.addSource", { productId, kind: "text", sha256: h("b"), text: "保温杯，304不锈钢，出厂价72.5元，起订100个" });
    await rest(boss, "product.addMedia", { productId, role: "image", sha256: h("c"), mime: "image/jpeg", bytes: 3000, storageKey: "k/c" });
    await tool(bot, "product.addMedia", { productId, role: "image", sha256: h("d"), mime: "image/webp", bytes: 900, storageKey: "k/d", derivedFrom: h("c"), edit: "white background" });
    const { skuId } = await tool(bot, "product.declareSku", {
      productId,
      attributes: { color: "silver" },
      facts: [
        { key: "schema:material", value: "304 stainless steel", confidence: 95 },
        { key: "x:packageWeight", value: "0.42", unit: "KGM", confidence: 80 },
        { key: "schema:countryOfOrigin", value: "CN" },
      ],
    });
    const cost = await tool(bot, "product.recordCost", { productId, skuId, currency: "CNY", amount: "72.50", moq: 100, leadTimeDays: 7 });
    expect(cost.costUsd).toBe("10.01395013");

    const pp = (await rest(boss, "product.attestationPreview", { productId }, "GET")).body;
    expect(pp.missing).toEqual([]);
    await rest(boss, "product.attest", { productId, contentHash: pp.contentHash });
    const reviewed = (await rest(admin, "product.review", { productId, decision: "approve" })).body;
    expect(reviewed.prices[0].priceUsd).toBe("12.20000000");

    // 买家的 AI：公开目录
    const found = await tool(null, "catalog.search", { q: "สแตนเลส", lang: "th" });
    expect(found.items[0]).toMatchObject({ productId, title: "กระติกน้ำสุญญากาศสแตนเลส 500 มล.", fromPriceUsd: "12.20" });
    const detail = (await rest(null, "catalog.getProduct", { productId, lang: "ar" }, "GET")).body;
    expect(detail.title).toBe("قارورة فراغ من الفولاذ المقاوم للصدأ 500 مل");
    expect(detail.jsonLd.offers).toMatchObject({ price: "12.20", priceCurrency: "USD" });
    expect(detail.skus[0].price.platformProfitUsd).toBe("0.00000000");
  });

  it("returns the original result when a command is retried with the same key", async () => {
    const partner: Actor = { kind: "partner", id: "partner-2" };
    const post = () =>
      app.request("/v1/supplier.invite", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": JSON.stringify(partner), "Idempotency-Key": "same" },
        body: JSON.stringify({ email: "x@factory.example" }),
      });
    const a = (await (await post()).json()) as any;
    const b = (await (await post()).json()) as any;
    expect(b).toEqual({ ...a, replayed: true });
  });

  it("closes non-public operations to anonymous callers and reports stable error codes", async () => {
    expect((await rest(null, "product.draft", { supplierId: "x", title: { zh: "x" }, category: "home", description: { zh: "x" } })).body.error.code).toBe("UNAUTHENTICATED");
    const other: Actor = { kind: "agent", id: "rogue", onBehalfOf: "supplier:someone-else" };
    const r = await rest(other, "supplier.updateProfile", { supplierId: "sup_none", companyName: "x", province: "x", city: "x", categories: [] });
    expect([403, 404]).toContain(r.status);
  });
});
