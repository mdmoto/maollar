import type { Db } from "@maollar/core";
import type { ListingExtractor } from "@maollar/domain";
import { sha256Hex, toBase64url } from "@maollar/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { OPERATIONS } from "../src/operations/index.js";
import { testDb, testServices, type Outbox } from "./helpers.js";

/**
 * 商家视角的完整流程（真实登录）：拍照、说一句话 → 授权平台 AI → 一键整理 → 确认属实。
 */
let db: Db;
let outbox: Outbox;
let app: ReturnType<typeof createApp>;
let seen: string[];

const extractor: ListingExtractor = {
  async extract(req) {
    seen = req.materials.map((m) => m.kind);
    return {
      model: { provider: "fake", name: "fake-vision-1" },
      title: { zh: "竹制砧板", en: "Bamboo Cutting Board", th: "เขียงไม้ไผ่", ar: "لوح تقطيع من الخيزران" },
      category: "home.kitchen.tools",
      description: { zh: "整竹压制。", en: "Pressed whole bamboo.", th: "ไม้ไผ่อัด", ar: "خيزران مضغوط" },
      skus: [
        {
          attributes: { size: "38x28cm" },
          facts: [
            { key: "schema:material", value: "bamboo" },
            { key: "schema:width", value: "38", unit: "CMT" },
            { key: "x:packageWeight", value: "1.1", unit: "KGM" },
            { key: "schema:countryOfOrigin", value: "CN" },
          ],
          cost: { currency: "CNY", amount: "45", moq: 50, leadTimeDays: 5 },
        },
      ],
      warnings: [],
    };
  },
};

beforeEach(async () => {
  db = await testDb();
  outbox = [];
  const platformKey = toBase64url(new Uint8Array(await crypto.subtle.exportKey("raw", ((await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair).publicKey)));
  const services = testServices(outbox, { agentName: "Maollar intake AI", agentKey: platformKey, extractor });
  app = createApp({ version: "test", operations: OPERATIONS, db: () => db, services: () => services });
});

let n = 0;
async function call(op: string, input: unknown, token?: string, method: "GET" | "POST" = "POST") {
  const headers: Record<string, string> = { "content-type": "application/json", "idempotency-key": `k${++n}` };
  if (token) headers.authorization = `Bearer ${token}`;
  const url = method === "GET" ? `/v1/${op}?${new URLSearchParams(input as Record<string, string>)}` : `/v1/${op}`;
  const res = await app.request(url, { method, headers, ...(method === "POST" ? { body: JSON.stringify(input) } : {}) });
  return { status: res.status, body: (await res.json()) as any };
}
async function login(email: string) {
  await call("auth.requestCode", { email });
  const code = /(\d{6})/.exec(outbox.at(-1)!.text)![1]!;
  return (await call("auth.verifyCode", { email, code })).body.token as string;
}

describe("one-tap intake for suppliers", () => {
  it("goes from a photo and a sentence to a listing awaiting the supplier's confirmation", async () => {
    const admin = await login("adam@maollar.test");
    await call("partner.register", { name: "p", email: "p@maollar.test" }, admin);
    const partner = await login("p@maollar.test");
    const { supplierId } = (await call("supplier.invite", { email: "boss@factory.test" }, partner)).body;
    const boss = await login("boss@factory.test");
    await call("supplier.join", { supplierId }, boss);

    // 商家：拍照、说一句话
    const { productId } = (await call("product.draft", { supplierId, title: { zh: "砧板" }, category: "home", description: { zh: "待整理" } }, boss)).body;
    const photo = new TextEncoder().encode("a photo of a bamboo board");
    const sha = await sha256Hex(photo);
    const up = await app.request(`/v1/files/${sha}`, { method: "PUT", headers: { authorization: `Bearer ${boss}`, "content-type": "image/jpeg", "content-length": String(photo.length) }, body: photo as BufferSource });
    expect(up.status).toBe(200);
    await call("product.addMedia", { productId, role: "image", sha256: sha }, boss);
    await call("product.addSource", { productId, kind: "text", text: "竹砧板 38x28 出厂45元 50个起 5天发货" }, boss);

    // 未授权平台 AI 时，提示先授权并给出公钥
    const denied = await call("intake.run", { productId }, boss);
    expect(denied.body.error.code).toBe("MANDATE_REQUIRED");
    const agent = (await call("intake.agent", {}, undefined, "GET")).body;
    expect(agent.available).toBe(true);
    await call("mandate.issue", { agentName: agent.agentName, agentKey: agent.agentKey, scopes: agent.scopes }, boss);

    // 一键整理
    const r = await call("intake.run", { productId }, boss);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ missing: [], model: { provider: "fake", name: "fake-vision-1" } });
    expect(seen).toEqual(["file", "text"]);

    // 商家看摘要、确认属实（唯一的人工决定）
    const preview = (await call("product.attestationPreview", { productId }, boss, "GET")).body;
    expect(preview.content.details.title.ar).toBe("لوح تقطيع من الخيزران");
    // 商家资料尚未审核通过，确认会提示
    expect((await call("product.attest", { productId, contentHash: preview.contentHash }, boss)).body.error.message).toBe("supplier is not approved yet");
  });

  it("reports when no model is configured", async () => {
    const services = testServices(outbox);
    const bare = createApp({ version: "test", operations: OPERATIONS, db: () => db, services: () => services });
    const res = await bare.request("/v1/intake.agent");
    expect(((await res.json()) as any).available).toBe(false);
  });
});
