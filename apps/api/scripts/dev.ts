/**
 * 本地开发服务器：内嵌 Postgres（PGlite）+ 内存文件存储 + 模拟的外部服务（邮件、Gemini、4PX、汇率）。
 * 只用于前端开发和截图检查，不连接任何真实账号。
 *
 *   pnpm --filter @maollar/api dev:local      → http://localhost:8787
 *   验证码打印在终端，也可以 GET /dev/last-code?email=…
 */
import { serve } from "@hono/node-server";
import { PGlite } from "@electric-sql/pglite";
import type { Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { domainKernel, supplierCommands, type ListingExtractor } from "@maollar/domain";
import { toBase64url } from "@maollar/shared";
import { createApp } from "../src/app.js";
import { memoryStore } from "../src/files/store.js";
import { OPERATIONS } from "../src/operations/index.js";
import type { Services } from "../src/protocol/registry.js";

const PORT = Number(process.env.PORT ?? 8787);
const pg = new PGlite();
for (const s of loadMigrationStatements()) await pg.exec(s);
const db = pg as unknown as Db;

const lastCodes = new Map<string, string>();
const platformKey = toBase64url(new Uint8Array(await crypto.subtle.exportKey("raw", ((await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair).publicKey)));

/** 模拟识别：从商家的一句话里取价格、起订量、发货天数，其余给出示例内容 */
const fakeExtractor: ListingExtractor = {
  async extract(req) {
    const text = req.materials.flatMap((m) => (m.kind === "text" ? [m.text] : [])).join(" ");
    const price = /(\d+(?:\.\d+)?)\s*元/.exec(text)?.[1] ?? "45";
    const moq = /(\d+)\s*(?:个|件|只)?起/.exec(text)?.[1] ?? "1";
    const days = /(\d+)\s*天/.exec(text)?.[1] ?? "5";
    const name = text.replace(/[，,。\s].*$/, "").slice(0, 20) || "竹制砧板";
    return {
      model: { provider: "dev", name: "simulated-intake" },
      title: { zh: name, en: `${name} (EN draft)`, th: `${name} (TH draft)`, ar: `${name} (AR draft)` },
      category: "home.kitchen",
      description: {
        zh: `${name}。根据商家提供的照片和说明整理，请核对材质与尺寸。`,
        en: "Prepared from the supplier's photos and notes. Please check material and size.",
        th: "จัดทำจากรูปภาพและคำอธิบายของผู้จำหน่าย",
        ar: "أُعدّ من صور المورد وملاحظاته",
      },
      skus: [
        {
          attributes: {},
          facts: [
            { key: "schema:material", value: "竹", confidence: 85 },
            { key: "schema:width", value: "38", unit: "CMT", confidence: 70 },
            { key: "x:packageWeight", value: "1.1", unit: "KGM", confidence: 60 },
            { key: "schema:countryOfOrigin", value: "CN", confidence: 95 },
          ],
          cost: { currency: "CNY", amount: price, moq: Number(moq), leadTimeDays: Number(days) },
        },
      ],
      warnings: ["包装重量按同类商品估算，请核对"],
    };
  },
};

const services: Services = {
  mediaBaseUrl: `http://localhost:${PORT}/media`,
  fx: async (c) => (c === "CNY" ? { usdRate: "0.13812345", source: "dev", at: new Date().toISOString() } : null),
  mailer: {
    async send(m) {
      const code = /(\d{6})/.exec(m.text)?.[1] ?? "";
      lastCodes.set(m.to, code);
      console.log(`[dev mail] ${m.to}: ${code}`);
    },
  },
  files: memoryStore(),
  stripe: null,
  carriers: async (req) => {
    const kg = Number(req.weightKg);
    return [
      { route: "4PX 经济", currency: "CNY", cost: (25 + 40 * kg).toFixed(2) },
      { route: "4PX 标准", currency: "CNY", cost: (45 + 60 * kg).toFixed(2) },
    ];
  },
  features: { wallet: false },
  intake: { agentName: "Maollar 整理助手", agentKey: platformKey, extractor: fakeExtractor },
  auth: {
    rpId: "localhost",
    rpName: "Maollar dev",
    origins: ["http://localhost:5173", "http://localhost:4173", "http://127.0.0.1:5173"],
    admins: { "admin@maollar.dev": "admin" },
    pepper: "dev-only-pepper",
    sessionDays: 30,
    oidc: { google: [], apple: [] },
  },
};

// 种子数据：一位合作伙伴邀请的商家（boss@factory.dev），尚未加入
const suppliers = supplierCommands(domainKernel);
const { supplierId } = await suppliers.invite(db, { kind: "partner", id: "dev-partner" }, { email: "boss@factory.dev" });
console.log(`[dev] invited supplier ${supplierId} (boss@factory.dev)`);

const app = createApp({ version: "dev", operations: OPERATIONS, db: () => db, services: () => services });
app.get("/dev/last-code", (c) => c.json({ code: lastCodes.get(String(c.req.query("email")).toLowerCase()) ?? null }));

serve({ fetch: app.fetch, port: PORT });
console.log(`[dev] Maollar API on http://localhost:${PORT}`);
