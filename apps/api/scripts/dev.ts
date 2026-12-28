/**
 * 本地开发服务器：内嵌 Postgres（PGlite）+ 内存文件存储 + 模拟的外部服务（邮件、Gemini、4PX、汇率）。
 * 只用于前端开发和截图检查，不连接任何真实账号。
 *
 *   pnpm --filter @maollar/api dev:local      → http://localhost:8787
 *   验证码打印在终端，也可以 GET /dev/last-code?email=…
 *   付款走模拟页面 /dev/pay/{orderId}（不经过 Stripe），点"付款"即记为已收款
 */
import { serve } from "@hono/node-server";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import type { Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { captureOrder, domainKernel, supplierCommands, type ListingExtractor } from "@maollar/domain";
import { toBase64url } from "@maollar/shared";
import { createApp } from "../src/app.js";
import { memoryStore } from "../src/files/store.js";
import { OPERATIONS } from "../src/operations/index.js";
import type { Services } from "../src/protocol/registry.js";
import { seedCatalog } from "./dev-seed.js";
import { anchorTreeHead, burnFees, issuance, memoryChain, processPayouts, reconcile, type SignerConfig } from "@maollar/signer";

const PORT = Number(process.env.PORT ?? 8787);
const BUYER_URL = process.env.BUYER_URL ?? "http://localhost:4174";
const pg = new PGlite({ extensions: { pg_trgm } });
for (const s of loadMigrationStatements()) await pg.exec(s);
const db = pg as unknown as Db;

const lastCodes = new Map<string, string>();
const lastMails = new Map<string, string>();
// 本地的树头签名密钥（每次启动重新生成）
const treeKeys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
const treePublic = toBase64url(new Uint8Array(await crypto.subtle.exportKey("raw", treeKeys.publicKey)));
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
      const code = (/code is (\d{6})/.exec(m.text) ?? /(\d{6})/.exec(m.text))?.[1] ?? "";
      lastCodes.set(m.to, code);
      lastMails.set(m.to, `${m.subject}\n\n${m.text}`);
      console.log(`[dev mail] ${m.to}: ${code}`);
    },
  },
  files: memoryStore(),
  // 模拟 Stripe：付款页换成本地页面，其余方法本地开发用不到
  stripe: {
    async createCheckout(o: { orderId: string }) {
      return { url: `http://localhost:${PORT}/dev/pay/${o.orderId}`, sessionId: `cs_dev_${o.orderId}` };
    },
    async refund(_paymentIntent: string, _amountUsd: string, key: string) {
      return { refundId: `re_dev_${key}`, status: "succeeded" };
    },
  } as unknown as Services["stripe"],
  carriers: async (req) => {
    const kg = Number(req.weightKg);
    return [
      { route: "4PX 经济", currency: "CNY", cost: (25 + 40 * kg).toFixed(2) },
      { route: "4PX 标准", currency: "CNY", cost: (45 + 60 * kg).toFixed(2) },
    ];
  },
  features: { wallet: false },
  // 本地开发：固定的展示汇率（不联网），只用来看多币种显示的效果
  displayRates: async () => ({
    rates: { USD: "1", THB: "32.1", SAR: "3.75", AED: "3.6725", EUR: "0.95", GBP: "0.79", CNY: "7.24" },
    source: "exchangerate-api" as const,
    at: new Date().toISOString(),
  }),
  // 兑换演示：本地链（内存），签名服务在本进程里每 3 秒运行一次
  exchange: {
    network: "localnet",
    mint: "LocalMaoMint111111111111111111111111111111",
    programId: "MaoProgram111111111111111111111111111111111",
    reserveAddress: "DistributionVau1t11111111111111111111111111",
    hotAddress: "Exchanger111111111111111111111111111111111",
    limits: { minimum: "1", perTx: "5000", perUserDay: "20000", platformDay: "1000000" },
    addressChangeDays: 7,
    freezeUrl: `${BUYER_URL}/freeze`,
  },
  // 本地演示数据，页面上会标明"演示"
  treeHead: { keyId: "dev-tree-1", publicKey: treePublic },
  price: { enabled: true, fetch: async () => ({ priceUsd: "0.0100", source: "Demo data", url: null, at: new Date().toISOString(), demo: true }) },
  intake: { agentName: "猫楽商城整理助手", agentKey: platformKey, extractor: fakeExtractor },
  auth: {
    rpId: "localhost",
    rpName: "MaoMall dev",
    origins: ["http://localhost:5173", "http://localhost:4173", "http://127.0.0.1:5173", "http://localhost:5174", "http://localhost:4174", "http://localhost:5175", "http://localhost:4175", "http://localhost:5176", "http://localhost:4176"],
    admins: { "admin@maollar.dev": "admin" },
    pepper: "dev-only-pepper",
    sessionDays: 30,
    oidc: { google: [], apple: [] },
    consentUrl: `${BUYER_URL}/authorize`,
  },
};

// 种子数据：一位合作伙伴邀请的商家（boss@factory.dev），尚未加入
const suppliers = supplierCommands(domainKernel);
const { supplierId } = await suppliers.invite(db, { kind: "partner", id: "dev-partner" }, { email: "boss@factory.dev" });
console.log(`[dev] invited supplier ${supplierId} (boss@factory.dev)`);

const app = createApp({ version: "dev", operations: OPERATIONS, db: () => db, services: () => services });
app.get("/dev/last-mail", (c) => c.text(lastMails.get(String(c.req.query("email")).toLowerCase()) ?? ""));
/** 演示用：给买家一笔已收货的订单奖励（第 1 档每美元 1000 Maocoin） */
app.post("/dev/reward", async (c) => {
  const email = String(c.req.query("email")).toLowerCase();
  const usd = String(c.req.query("usd") ?? "20");
  const { rows } = await db.query<{ principal_id: string }>("SELECT principal_id FROM accounts WHERE email = $1 AND kind = 'buyer'", [email]);
  if (!rows[0]) return c.json({ error: "no buyer with this e-mail" }, 404);
  const orderId = `dev_${Date.now()}`;
  const sys = { kind: "provider" as const, id: "dev" };
  const pub = { orderId, buyerRef: rows[0].principal_id, provider: "dev", amountUsd: usd, providerFeeUsd: "0", eligibleUsd: usd, payables: [{ supplierId: "dev", amountUsd: "0.01" }] };
  await domainKernel.commit(db, { streamType: "dev-order", streamId: orderId, expectedVersion: 0, type: "PaymentCaptured", public: pub, actor: sys });
  await domainKernel.commit(db, { streamType: "dev-order", streamId: orderId, expectedVersion: 1, type: "DeliveryConfirmed", public: { orderId }, actor: sys });
  return c.json({ ok: true, orderId });
});
app.get("/dev/last-code", (c) => c.json({ code: lastCodes.get(String(c.req.query("email")).toLowerCase()) ?? null }));

app.get("/dev/pay/:orderId", async (c) => {
  const id = c.req.param("orderId");
  const { rows } = await db.query<{ totals: unknown; status: string }>("SELECT totals, status FROM orders_view WHERE id = $1", [id]);
  const o = rows[0];
  if (!o) return c.text("order not found", 404);
  const total = (typeof o.totals === "string" ? JSON.parse(o.totals) : o.totals) as { totalUsd: string };
  return c.html(`<!doctype html><meta name=viewport content="width=device-width"><title>Simulated payment</title>
<body style="font:16px system-ui;max-width:28rem;margin:3rem auto;padding:0 1rem">
<p style="color:#a33">Local development only. This page stands in for Stripe Checkout.</p>
<h1>Pay $${Number(total.totalUsd).toFixed(2)}</h1><p>Order ${id} · ${o.status}</p>
<form method=post><button style="font:inherit;padding:.8rem 1.6rem">Pay (simulated)</button></form>
<p><a href="${BUYER_URL}/orders/${id}">Cancel and go back</a></p></body>`);
});
app.post("/dev/pay/:orderId", async (c) => {
  const id = c.req.param("orderId");
  const { rows } = await db.query<{ totals: unknown }>("SELECT totals FROM orders_view WHERE id = $1", [id]);
  const total = (typeof rows[0]!.totals === "string" ? JSON.parse(rows[0]!.totals as string) : rows[0]!.totals) as { totalUsd: string };
  // 按 2.9% + 0.30 估一个手续费，取到分
  const fee = (Math.round((Number(total.totalUsd) * 0.029 + 0.3) * 100) / 100).toFixed(2);
  await captureOrder(db, domainKernel, { orderId: id, provider: "stripe", providerRef: `pi_dev_${id}`, amountUsd: Number(total.totalUsd).toFixed(2), providerFeeUsd: fee, idempotencyKey: `pi:pi_dev_${id}` });
  return c.redirect(`${BUYER_URL}/orders/${id}?paid=1`);
});

serve({ fetch: app.fetch, port: PORT });

// 本地签名服务：链上程序是内存模拟的（创世 1 亿枚已铸，第 1 档在发放金库里）
const chain = memoryChain({ reportDelaySecs: 60n });
const signerCfg: SignerConfig = { limits: services.exchange.limits, confirmWaitMs: 0, burnEveryMs: 60_000 };
let ticks = 0;
setInterval(() => {
  void (async () => {
    const r = await processPayouts(db, chain, signerCfg);
    if (r.sent.length || r.settled.length || r.failed.length) console.log(`[dev signer] ${JSON.stringify(r)}`);
    if (ticks++ % 10 === 0) {
      chain.tick(30n);
      await issuance(db, chain, signerCfg);
      await burnFees(db, chain, signerCfg);
      await reconcile(db, chain, signerCfg);
      // 演示：每分钟锚定一次（生产默认每天）
      await anchorTreeHead(db, chain, { treeKey: { keyId: "dev-tree-1", privateKey: treeKeys.privateKey }, signEveryMs: 0, anchorEveryMs: 60_000 });
    }
  })().catch((e) => console.error("[dev signer]", e));
}, 3000);
const n = await seedCatalog(app, (e) => lastCodes.get(e.toLowerCase()));
console.log(`[dev] seeded ${n} approved products`);
console.log(`[dev] Maollar API on http://localhost:${PORT}`);
