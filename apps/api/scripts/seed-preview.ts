/**
 * 给预览环境写入示例目录（和本地开发同一套：四家商家、六个在售商品）。
 *
 * 预览环境还没有发信服务，示例账号收不到验证码。所以登录这一步在本进程里做：
 * 用和预览接口相同的数据库、相同的 AUTH_PEPPER 签发登录令牌（令牌只存在内存里，不打印、不落盘），
 * 其余所有操作（上传图片、建商品、审核）都通过公网调用已部署的预览接口，和真实商家走同一条路径。
 *
 *   API_URL=https://… DATABASE_URL=postgres://… AUTH_PEPPER=… ADMINS="…" pnpm --filter @maollar/api exec tsx scripts/seed-preview.ts
 *
 * 只在预览环境运行。先写基础示例（目录为空时），再用 preview-catalog.ts 给每款商品加颜色规格、
 * 下架以前"一个颜色一件"的示例商品，再写入 preview-catalog-gen.py 生成的约 280 款示例商品。可以重复运行，做过的会跳过。SEED_MINUTES（默认不限）到时间就停下。
 */
import { fromPostgresJs, POSTGRES_JS_OPTIONS } from "@maollar/core";
import postgres from "postgres";
import { createApp } from "../src/app.js";
import { parseAdmins } from "../src/auth/config.js";
import { imageSize } from "../src/files/image-size.js";
import { memoryStore } from "../src/files/store.js";
import { OPERATIONS } from "../src/operations/index.js";
import type { Services } from "../src/protocol/registry.js";
import { seedCatalog } from "./dev-seed.js";
import { generatedCatalog, seedGenerated, seedVariants } from "./preview-catalog.js";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};
const API_URL = need("API_URL").replace(/\/$/, "");
const sql = postgres(need("DATABASE_URL"), { ...POSTGRES_JS_OPTIONS, max: 2 });
const db = fromPostgresJs(sql as never);

const approved = async () => Number((await db.query<{ n: string }>("SELECT count(*)::text AS n FROM products_view WHERE status = 'approved'")).rows[0]?.n ?? 0);
const before = Number((await db.query<{ n: string }>("SELECT count(*)::text AS n FROM events WHERE type = 'ProductApproved'")).rows[0]?.n ?? 0);
const BASE_ONLY = process.env.SEED_TARGET === "1"; // 部署时只写基础示例，不做加规格、下架

const codes = new Map<string, string>();
const services: Services = {
  mediaBaseUrl: `${API_URL}/media`,
  fx: async () => null,
  mailer: {
    async send(m) {
      const code = (/code is (\d{6})/.exec(m.text) ?? /(\d{6})/.exec(m.text))?.[1];
      if (code) codes.set(m.to.toLowerCase(), code);
    },
  },
  files: memoryStore(),
  carriers: null,
  features: { wallet: false },
  stripe: null,
  intake: { agentName: "seed", agentKey: null, extractor: null },
  exchange: { network: null, mint: null, programId: null, reserveAddress: null, hotAddress: null, limits: { minimum: "1", perTx: "1", perUserDay: "1", platformDay: "1" }, addressChangeDays: 7, freezeUrl: `${API_URL}/freeze` },
  treeHead: { keyId: null, publicKey: null },
  price: { enabled: false, fetch: async () => null },
  auth: {
    rpId: "localhost",
    rpName: "seed",
    origins: [],
    admins: parseAdmins(need("ADMINS")),
    pepper: need("AUTH_PEPPER"),
    sessionDays: 1,
    oidc: { google: [], apple: [] },
    consentUrl: `${API_URL}/authorize`,
  },
};
const local = createApp({ version: "seed", operations: OPERATIONS, services: () => services, db: () => db });

/** 登录相关的两步在本进程里完成，其余请求发给预览接口 */
const LOCAL = new Set(["/v1/auth.requestCode", "/v1/auth.verifyCode"]);
const app = {
  async request(input: string, init?: RequestInit) {
    const path = input.split("?")[0]!;
    if (LOCAL.has(path)) return local.request(input, init);
    return fetch(`${API_URL}${input}`, init);
  },
};

const code = (email: string) => codes.get(email.toLowerCase());
if (before === 0) console.log(`seeded ${await seedCatalog(app, code)} base products`);
const look = {
  async supplierOf(email: string) {
    return (await db.query<{ principal_id: string }>("SELECT principal_id FROM accounts WHERE email = $1 AND kind = 'supplier' LIMIT 1", [email])).rows[0]?.principal_id ?? null;
  },
  async approvedProductsOf(supplierId: string) {
    return (await db.query<{ id: string }>("SELECT id FROM products_view WHERE supplier_id = $1 AND status = 'approved' ORDER BY id", [supplierId])).rows.map((r) => r.id);
  },
  async productByTitle(supplierId: string, titleEn: string) {
    return (await db.query<{ id: string }>("SELECT id FROM products_view WHERE supplier_id = $1 AND title->>'en' = $2 ORDER BY id LIMIT 1", [supplierId, titleEn])).rows[0]?.id ?? null;
  },
  async liveProductsOf(supplierId: string) {
    return (
      await db.query<{ id: string; title: string; status: string }>("SELECT id, title->>'en' AS title, status FROM products_view WHERE supplier_id = $1 AND status <> 'delisted' ORDER BY id", [supplierId])
    ).rows;
  },
};
const minutes = Number(process.env.SEED_MINUTES ?? 0);
const deadline = minutes > 0 ? Date.now() + minutes * 60_000 : Number.POSITIVE_INFINITY;
if (!BASE_ONLY) {
  const r = await seedVariants(app, code, look, deadline);
  console.log(`delisted ${r.delisted} old demo products; added ${r.added} colour variants to ${r.enriched} products`);
  const items = generatedCatalog();
  if (!items) console.log("preview-catalog/catalog.json not found: run preview-catalog-gen.py first to add the generated products");
  else if (Date.now() < deadline) {
    const g = await seedGenerated(app, code, look, items, deadline);
    console.log(`generated catalog: ${g.created} products written, ${g.skipped} already on sale, ${items.length} in total`);
  }
}
// 补记早期上传的图片宽高（2026-12-22 之前上传的没有）：只处理在售商品公开可读的图片
const missing = (await db.query<{ sha256: string }>("SELECT sha256 FROM files WHERE mime LIKE 'image/%' AND width IS NULL")).rows;
let measured = 0;
for (const { sha256 } of missing) {
  if (Date.now() >= deadline) break;
  const res = await fetch(`${API_URL}/media/${sha256}`).catch(() => null);
  if (!res?.ok) continue;
  const size = imageSize(new Uint8Array(await res.arrayBuffer()));
  if (!size) continue;
  await db.query("UPDATE files SET width = $2, height = $3 WHERE sha256 = $1 AND width IS NULL", [sha256, size.width, size.height]);
  measured++;
}
if (missing.length) console.log(`recorded the size of ${measured} of ${missing.length} earlier images`);
// 预先取一遍每种包裹的运费报价（写进 carrier_quotes 缓存），买家打开商品页时不用等物流商。
// 运费只看重量和尺寸：按这几项去重（颜色不同、包裹相同的规格只取一次）；部署时最多花 3 分钟，其余交给每天的定时任务
{
  const warmUntil = BASE_ONLY ? Math.min(deadline, Date.now() + 3 * 60_000) : deadline;
  const { rows } = await db.query<{ id: string }>(
    `SELECT DISTINCT ON (parcel) id FROM (
       SELECT s.id, (SELECT jsonb_agg(jsonb_build_array(f->>'key', f->>'value', f->>'unit') ORDER BY f->>'key') FROM jsonb_array_elements(s.facts) f
                      WHERE f->>'key' IN ('x:packageWeight', 'schema:width', 'schema:height', 'schema:depth')) AS parcel
         FROM skus_view s JOIN products_view p ON p.id = s.product_id WHERE p.status = 'approved'
     ) x ORDER BY parcel, id`,
  );
  let warmed = 0;
  let next = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next < rows.length && Date.now() < warmUntil) {
        const sku = rows[next++]!.id;
        const res = await fetch(`${API_URL}/v1/catalog.shippingEstimate?skuId=${sku}`).catch(() => null);
        if (res?.ok) warmed++;
      }
    }),
  );
  console.log(`warmed shipping quotes for ${warmed} of ${rows.length} parcel types`);
}
console.log(`the preview catalog now has ${await approved()} products on sale`);
await sql.end();
