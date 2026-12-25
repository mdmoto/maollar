import type { ExtractionRequest } from "@maollar/domain";
import { FACT_KEYS } from "@maollar/domain";
import { describe, expect, it } from "vitest";
import { airwallexFx } from "../src/integrations/airwallex.js";
import { cloudflareMailer } from "../src/integrations/cloudflare-email.js";
import { geminiExtractor } from "../src/integrations/gemini.js";

/** 外部接口用模拟的 fetch 测试请求格式和结果解析；真实账号接入时再做一次联调 */
function mockFetch(handler: (url: string, init: RequestInit) => unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    const out = handler(String(url), init);
    return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 200 });
  }) as typeof fetch;
  return { fn, calls };
}

describe("Airwallex FX", () => {
  it("logs in once, then derives USD per CNY from the client-level quote", async () => {
    const m = mockFetch((url) =>
      url.endsWith("/authentication/login")
        ? { token: "tok", expires_at: new Date(Date.now() + 30 * 60_000).toISOString() }
        : { created_at: "2026-12-04T01:17:00+0000", currency_pair: "USDCNY", rate_details: [{ level: "CLIENT", buy_amount: 10000, sell_amount: 1381.2345, rate: 7.24 }] },
    );
    const fx = airwallexFx({ clientId: "id", apiKey: "key", environment: "sandbox", fetch: m.fn });
    expect(await fx("CNY")).toEqual({ usdRate: "0.13812345", source: "airwallex:sandbox", at: "2026-12-04T01:17:00.000Z" });
    await fx("CNY");
    expect(m.calls.filter((c) => c.url.endsWith("/login"))).toHaveLength(1);
    const rateCall = m.calls.find((c) => c.url.includes("/fx/rates/current"))!;
    expect(rateCall.url).toBe("https://api.sandbox.airwallex.com/api/v1/fx/rates/current?buy_currency=CNY&sell_currency=USD&buy_amount=10000");
    expect((rateCall.init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(await fx("USD")).toMatchObject({ usdRate: "1" });
  });

  it("returns null instead of a wrong rate when Airwallex fails", async () => {
    const m = mockFetch((url) => (url.endsWith("/login") ? { token: "t", expires_at: new Date(Date.now() + 1e6).toISOString() } : new Response("{}", { status: 500 })));
    expect(await airwallexFx({ clientId: "i", apiKey: "k", environment: "production", fetch: m.fn })("CNY")).toBeNull();
  });
});

describe("Gemini intake", () => {
  const request = (materials: ExtractionRequest["materials"]): ExtractionRequest => ({
    supplier: { companyName: "示例公司", categories: ["home.kitchen"] },
    product: null,
    materials,
    languages: ["en", "th", "ar", "zh"],
    requiredFacts: ["x:packageWeight", "schema:countryOfOrigin"],
    factVocabulary: FACT_KEYS,
  });
  const answer = {
    title: { en: "Board", th: "เขียง", ar: "لوح", zh: "砧板" },
    category: "home.kitchen.tools",
    description: { en: "d", th: "d", ar: "d", zh: "d" },
    skus: [{ attributes: {}, facts: [{ key: "schema:material", value: "bamboo", unit: "", confidence: 90 }] }],
    warnings: ["no price stated"],
  };

  it("sends text and images inline, asks for JSON, and stamps the model", async () => {
    const m = mockFetch(() => ({ candidates: [{ content: { parts: [{ text: "```json\n" + JSON.stringify(answer) + "\n```" }] } }] }));
    const x = geminiExtractor({ apiKey: "g-key", model: "gemini-test", fetch: m.fn });
    const out = await x.extract(
      request([
        { kind: "text", text: "竹砧板 出厂45元" },
        { kind: "file", role: "image", sha256: "a".repeat(64), mime: "image/jpeg", load: async () => new Uint8Array([1, 2, 3]) },
        { kind: "file", role: "source", sha256: "b".repeat(64), mime: "application/zip", load: async () => new Uint8Array([9]) },
      ]),
    );
    const call = m.calls[0]!;
    expect(call.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent");
    expect((call.init.headers as Record<string, string>)["x-goog-api-key"]).toBe("g-key");
    const body = JSON.parse(String(call.init.body));
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    const parts = body.contents[0].parts;
    expect(parts.some((p: any) => p.text === "Supplier wrote: 竹砧板 出厂45元")).toBe(true);
    expect(parts.find((p: any) => p.inline_data)).toEqual({ inline_data: { mime_type: "image/jpeg", data: "AQID" } });
    expect(out.model).toEqual({ provider: "google", name: "gemini-test" });
    expect(out.skus[0]!.facts[0]).not.toHaveProperty("unit");
    expect(out.warnings).toEqual(["no price stated", `material not sent to the model: application/zip ${"b".repeat(8)}`]);
  });

  it("fails loudly when the model does not return JSON", async () => {
    const m = mockFetch(() => ({ candidates: [{ content: { parts: [{ text: "Sorry, I cannot help." }] } }] }));
    await expect(geminiExtractor({ apiKey: "k", model: "m", fetch: m.fn }).extract(request([{ kind: "text", text: "x" }]))).rejects.toThrow(/not JSON/);
  });
});

describe("Cloudflare Email Service", () => {
  it("sends from the configured sender and maps failures to a stable code", async () => {
    const sent: unknown[] = [];
    const ok = cloudflareMailer({ send: async (m) => (sent.push(m), { messageId: "1" }) }, { email: "no-reply@maollar.com", name: "Maollar" });
    await ok.send({ to: "boss@factory.test", subject: "code", text: "123456" });
    expect(sent).toEqual([{ to: "boss@factory.test", from: { email: "no-reply@maollar.com", name: "Maollar" }, subject: "code", text: "123456" }]);
    const bad = cloudflareMailer({ send: async () => Promise.reject(Object.assign(new Error("x"), { code: "E_RECIPIENT_NOT_VERIFIED" })) }, { email: "a@b.c", name: "M" });
    await expect(bad.send({ to: "x@y.z", subject: "s", text: "t" })).rejects.toMatchObject({ code: "MAIL_SEND_FAILED" });
  });
});

describe("4PX freight quote", () => {
  it("signs the request as MD5(sorted params + body + secret) and parses the routes", async () => {
    const { createHash } = await import("node:crypto");
    const { fourPxQuoter } = await import("../src/integrations/fourpx.js");
    let seen: { url: string; body: string } | null = null;
    const quote = fourPxQuoter({
      appKey: "AK",
      appSecret: "SECRET",
      fetch: (async (url: string, init: RequestInit) => {
        seen = { url: String(url), body: String(init.body) };
        return Response.json({ result: "1", data: JSON.stringify([{ logistics_product_code: "PX01", lump_sum_fee: 41.8, logistics_product_name: "联邮通挂号" }, { logistics_product_code: "PX02", lump_sum_fee: "93.6" }, { logistics_product_code: "BAD", lump_sum_fee: 0 }]) });
      }) as unknown as typeof fetch,
    });
    const routes = await quote({ carrier: "4px", country: "TH", postalCode: "10110", city: "Bangkok", weightKg: "0.42" });
    expect(routes).toEqual([
      { route: "PX01", currency: "CNY", cost: "41.80", info: { logistics_product_name: "联邮通挂号" } },
      { route: "PX02", currency: "CNY", cost: "93.60", info: {} },
    ]);
    const u = new URL(seen!.url);
    expect(u.pathname).toBe("/router/api/service");
    expect(u.searchParams.get("method")).toBe("ds.xms.estimated_cost.get");
    expect(JSON.parse(seen!.body)).toMatchObject({ country_code: "TH", weight: "420", post_code: "10110", cargocode: "P" });
    const expected = createHash("md5")
      .update(`app_keyAKformatjsonmethodds.xms.estimated_cost.gettimestamp${u.searchParams.get("timestamp")}v1.0.0${seen!.body}SECRET`)
      .digest("hex");
    expect(u.searchParams.get("sign")).toBe(expected);
  });

  it("reports 4PX's own error message when a quote fails", async () => {
    const { fourPxQuoter } = await import("../src/integrations/fourpx.js");
    const quote = fourPxQuoter({
      appKey: "a",
      appSecret: "s",
      fetch: (async () => Response.json({ result: "0", msg: "system error", errors: [{ error_code: "000002", error_msg: "sign invalid" }] })) as unknown as typeof fetch,
    });
    await expect(quote({ carrier: "4px", country: "US", weightKg: "1" })).rejects.toThrow("4PX: system error · 000002 · sign invalid");
  });
});
