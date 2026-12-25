import { PGlite } from "@electric-sql/pglite";
import type { Actor, Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { OPERATIONS } from "../src/operations/index.js";
import { sha256Hex } from "@maollar/shared";
import { testDb, testServices } from "./helpers.js";

/**
 * 端到端：商家只做两件事（丢素材、确认属实），其余全部由 AI 通过 MCP 工具完成。
 * 测试里用请求头模拟已认证的身份；正式的身份认证接入后替换。
 */
let db: PGlite & Db;
const app = createApp({
  version: "test",
  operations: OPERATIONS,
  db: () => db,
  services: ((s) => () => s)(testServices()),
  // 这里用请求头直接指定身份，专注测试业务流程；真实认证见 auth.test.ts
  authenticate: async (req) => {
    const h = req.headers.get("x-test-actor");
    if (!h) return null;
    const actor = JSON.parse(h) as Actor;
    return { actor, scopes: actor.kind === "agent" ? ["catalog.write"] : null, session: null };
  },
});

let n = 0;
const fileBytes = (label: string) => new TextEncoder().encode(`fake file content: ${label}`);
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
/** 只有文件头的假 PNG：接口从文件头读宽高 */
function png(width: number, height: number, label: string) {
  const head = new Uint8Array(24);
  head.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(head.buffer).setUint32(16, width);
  new DataView(head.buffer).setUint32(20, height);
  const tail = new TextEncoder().encode(label);
  const out = new Uint8Array(head.length + tail.length);
  out.set(head);
  out.set(tail, head.length);
  return out;
}

/** 商家用 PUT 直接上传原始字节 */
async function put(actor: Actor, label: string, mime: string) {
  const data = fileBytes(label);
  const sha = await sha256Hex(data);
  const res = await app.request(`/v1/files/${sha}`, {
    method: "PUT",
    headers: { "content-type": mime, "content-length": String(data.length), "x-test-actor": JSON.stringify(actor) },
    body: data,
  });
  expect(res.status).toBe(200);
  return sha;
}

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
  db = await testDb();
});

describe("AI-native onboarding and listing over REST and MCP", () => {
  it("runs the whole flow with two human actions", async () => {
    const partner: Actor = { kind: "partner", id: "partner-1" };
    const admin: Actor = { kind: "admin", id: "adam" };
    const { supplierId } = (await rest(partner, "supplier.invite", { email: "boss@factory.example" })).body;
    const boss: Actor = { kind: "supplier", id: supplierId };
    const bot: Actor = { kind: "agent", id: "maollar-intake", onBehalfOf: `supplier:${supplierId}`, mandateId: "mdt_1" };
    expect((await rest(boss, "supplier.join", { supplierId })).status).toBe(200);

    // 商家拍营业执照；AI 通过 MCP 上传、识别、填资料
    const licence = (await tool(bot, "files.uploadBase64", { mime: "image/jpeg", base64: b64(fileBytes("licence")) })).sha256;
    await tool(bot, "supplier.addDocument", { supplierId, docType: "business_license", sha256: licence });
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
    await tool(bot, "product.addSource", { productId, kind: "text", text: "保温杯，304不锈钢，出厂价72.5元，起订100个" });
    const photo = await put(boss, "photo", "image/jpeg");
    await rest(boss, "product.addMedia", { productId, role: "image", sha256: photo });
    const edited = (await tool(bot, "files.uploadBase64", { mime: "image/webp", base64: b64(fileBytes("edited")) })).sha256;
    await tool(bot, "product.addMedia", { productId, role: "image", sha256: edited, derivedFrom: photo, edit: "white background" });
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
    // 拼错、跨语言、联想、相关商品
    const typo = (await rest(null, "catalog.search", { q: "stainles botle", lang: "en" }, "GET")).body;
    expect(typo.items[0]).toMatchObject({ productId });
    const suggest = (await rest(null, "catalog.suggest", { q: "vacu", lang: "en" }, "GET")).body;
    expect(suggest.suggestions[0]).toMatchObject({ productId, count: 1 });
    expect((await rest(null, "catalog.related", { productId, lang: "en" }, "GET")).body.items).toEqual([]);
    const detail = (await rest(null, "catalog.getProduct", { productId, lang: "ar" }, "GET")).body;
    expect(detail.title).toBe("قارورة فراغ من الفولاذ المقاوم للصدأ 500 مل");
    expect(detail.jsonLd.offers).toMatchObject({ price: "12.20", priceCurrency: "USD" });
    expect(detail.skus[0].price.platformProfitUsd).toBe("0.00000000");

    // 公开媒体：上架商品的图片可以公开访问；营业执照永远不公开
    const img = await app.request(`/media/${edited}`);
    expect(img.status).toBe(200);
    expect(img.headers.get("cache-control")).toContain("immutable");
    expect(new TextDecoder().decode(await img.arrayBuffer())).toBe("fake file content: edited");
    expect((await app.request(`/media/${licence}`)).status).toBe(404);

    // 缩小版（docs/07 B10）：没有时 ?w=480 给原图、只缓存一小时；登记后给缩小版、长期缓存
    const early = await app.request(`/media/${edited}?w=480`);
    expect(new TextDecoder().decode(await early.arrayBuffer())).toBe("fake file content: edited");
    expect(early.headers.get("cache-control")).toBe("public, max-age=3600");
    const small = (await tool(bot, "files.uploadBase64", { mime: "image/png", base64: b64(png(480, 360, "small")) })).sha256;
    const medium = (await tool(bot, "files.uploadBase64", { mime: "image/png", base64: b64(png(1200, 900, "medium")) })).sha256;
    const tooWide = (await tool(bot, "files.uploadBase64", { mime: "image/png", base64: b64(png(1300, 975, "wide")) })).sha256;
    await expect(tool(bot, "files.addVariants", { sha256: edited, variants: [{ width: 1200, sha256: tooWide }] })).rejects.toThrow(/INVALID_INPUT/);
    expect(await tool(bot, "files.addVariants", { sha256: edited, variants: [{ width: 480, sha256: small }, { width: 1200, sha256: medium }] })).toEqual({ saved: [480, 1200] });
    const thumb = await app.request(`/media/${edited}?w=480`);
    expect(new TextDecoder().decode(await thumb.arrayBuffer())).toMatch(/small$/);
    expect(thumb.headers.get("cache-control")).toContain("immutable");
    expect(new TextDecoder().decode(await (await app.request(`/media/${edited}?w=1200`)).arrayBuffer())).toMatch(/medium$/);
    expect(new TextDecoder().decode(await (await app.request(`/media/${edited}`)).arrayBuffer())).toBe("fake file content: edited");
    // 缩小版只能通过原图地址加 ?w= 取，本身不单独公开
    expect((await app.request(`/media/${small}`)).status).toBe(404);
    // 商家本人可以下载自己的私有文件，别人不行
    const own = await app.request(`/v1/files/${licence}`, { headers: { "x-test-actor": JSON.stringify(boss) } });
    expect(own.status).toBe(200);
    const stranger = await app.request(`/v1/files/${licence}`, { headers: { "x-test-actor": JSON.stringify({ kind: "supplier", id: "sup_other" }) } });
    expect(stranger.status).toBe(404);
  });

  it("verifies uploads and keeps files scoped to their owner", async () => {
    const a: Actor = { kind: "supplier", id: "sup_a" };
    const data = fileBytes("x");
    const sha = await sha256Hex(data);
    const upload = (headers: Record<string, string>, body: Uint8Array = data, hash = sha) =>
      app.request(`/v1/files/${hash}`, { method: "PUT", headers: { "x-test-actor": JSON.stringify(a), ...headers }, body: body as BufferSource });
    const wrongHash = await upload({ "content-type": "image/png", "content-length": String(data.length) }, data, "0".repeat(64));
    expect(((await wrongHash.json()) as any).error.code).toBe("HASH_MISMATCH");
    const exe = await upload({ "content-type": "application/x-msdownload", "content-length": String(data.length) });
    expect(((await exe.json()) as any).error.code).toBe("UNSUPPORTED_MEDIA_TYPE");
    const anon = await app.request(`/v1/files/${sha}`, { method: "PUT", headers: { "content-type": "image/png", "content-length": String(data.length) }, body: data as BufferSource });
    expect(anon.status).toBe(401);
    expect((await upload({ "content-type": "image/png", "content-length": String(data.length) })).status).toBe(200);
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
