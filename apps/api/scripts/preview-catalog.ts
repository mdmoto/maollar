/**
 * 预览环境的示例目录（2026-12-22 改为真实结构，负责人决定"十几款就十几款"）：
 * 每款基础示例商品（dev-seed.ts）下面挂多个颜色规格，图片在 preview-assets（由 preview-assets-gen.py 生成）。
 * 以前"一个颜色一件商品"的 6 家示例工厂的商品，由平台下架（账本只追加，不删除）。
 * 2026-12-23 起，再加约 280 款不同品类的示例商品（负责人要求至少 200 款，让瀑布流能滑起来）：
 * 图片和目录由 preview-catalog-gen.py 生成到 preview-catalog/（不进仓库，Seed preview 工作流运行时现生成），
 * 挂在同样这 6 家示例工厂名下。图是程序画的示意图，商品名带"款式"，都只是演示数据。
 * 全部通过公开接口写入，和真实商家、管理员走同一条路径；可以重复运行，已经做过的步骤会跳过。
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SEED } from "./dev-seed.js";

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };
type L = Record<string, string>;
type Variant = { file: string; base: string; variant: L };

const dir = (name: string) => fileURLToPath(new URL(`./${name}`, import.meta.url));
const VARIANTS = JSON.parse(readFileSync(dir("preview-assets/variants.json"), "utf8")) as Variant[];

/** 同一个输入每次都得到同样的小数（0–1），让价格浮动可重复 */
function jitter(s: string) {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return ((h >>> 0) % 1000) / 1000;
}

const SUPPLIERS = Array.from({ length: 6 }, (_, i) => {
  const n = String(i + 1).padStart(2, "0");
  return { email: `factory${n}@seed.dev`, zh: `示例工厂 ${n}（预览数据）`, en: `Demo Factory ${n} (preview data)` };
});

/** seed-preview.ts 提供的数据库查询（只读） */
export type PreviewLookup = {
  supplierOf(email: string): Promise<string | null>;
  approvedProductsOf(supplierId: string): Promise<string[]>;
  productByTitle(supplierId: string, titleEn: string): Promise<string | null>;
  /** 商家名下没下架的商品（英文标题 → id、状态） */
  liveProductsOf(supplierId: string): Promise<{ id: string; title: string; status: string }[]>;
};

type SkuRow = { id: string; attributes: Record<string, string>; facts: { key: string; value: unknown; unit?: string }[]; media_ids: string[] | null };

/** 通过公开接口写数据的小工具：幂等键重试、登录、上传、限时并发 */
function client(app: App, lastCode: (email: string) => string | undefined, deadline: number) {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** 写操作：同一个幂等键重试，网络错误、5xx、409、429 时退避重试 */
  async function call<T>(token: string | null, op: string, input: unknown): Promise<T> {
    const key = crypto.randomUUID();
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await app.request(`/v1/${op}`, {
          signal: AbortSignal.timeout(30_000),
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": key, ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify(input),
        });
        const body = (await res.json()) as T & { error?: { code: string; message: string } };
        if (res.ok) return body;
        if (attempt < 6 && (res.status >= 500 || res.status === 409 || res.status === 429)) {
          await sleep(500 * 2 ** attempt);
          continue;
        }
        throw new Error(`${op}: ${res.status} ${body.error?.code} ${body.error?.message}`);
      } catch (e) {
        if (attempt < 6 && !(e instanceof Error && e.message.startsWith(`${op}:`))) {
          await sleep(500 * 2 ** attempt);
          continue;
        }
        throw e;
      }
    }
  }
  async function get<T>(token: string, op: string, input: Record<string, string>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const res = await app.request(`/v1/${op}?${new URLSearchParams(input)}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
      const body = (await res.json()) as T & { error?: { code: string; message: string } };
      if (res.ok) return body;
      if (attempt < 6 && res.status >= 500) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      throw new Error(`${op}: ${res.status} ${body.error?.code} ${body.error?.message}`);
    }
  }
  /** 登录；同一邮箱一分钟内只能要一次验证码，被限流时等一会儿再要。并发的任务共用同一次登录 */
  const tokens = new Map<string, Promise<string>>();
  function signIn(email: string) {
    let p = tokens.get(email);
    if (!p) {
      p = (async () => {
        for (let attempt = 0; ; attempt++) {
          const res = await app.request("/v1/auth.requestCode", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) });
          if (res.ok) break;
          if (res.status === 429 && attempt < 5) {
            await sleep(65_000);
            continue;
          }
          throw new Error(`auth.requestCode ${email}: ${res.status}`);
        }
        return (await call<{ token: string }>(null, "auth.verifyCode", { email, code: lastCode(email) })).token;
      })();
      tokens.set(email, p);
    }
    return p;
  }
  async function upload(token: string, path: string, mime: string) {
    const bytes = readFileSync(dir(path));
    const sha = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    for (let attempt = 0; ; attempt++) {
      const res = await app.request(`/v1/files/${sha}`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": mime, "content-length": String(bytes.length) }, body: bytes });
      if (res.ok) return sha;
      if (attempt < 6 && res.status >= 500) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      throw new Error(`upload ${path}: ${res.status} ${await res.text()}`);
    }
  }
  /** 并发跑一组任务，到时间就不再开始新的 */
  async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
    let next = 0;
    await Promise.all(
      Array.from({ length: n }, async () => {
        while (next < items.length && Date.now() < deadline) await fn(items[next++]!);
      }),
    );
  }

  return { call, get, signIn, upload, pool };
}

export async function seedVariants(app: App, lastCode: (email: string) => string | undefined, look: PreviewLookup, deadline = Number.POSITIVE_INFINITY) {
  const { call, get, signIn, upload, pool } = client(app, lastCode, deadline);
  const admin = await signIn("admin@maollar.dev");

  // 1. 以前"一个颜色一件"的示例工厂商品：平台下架
  let delisted = 0;
  for (const f of SUPPLIERS) {
    const supplierId = await look.supplierOf(f.email);
    if (!supplierId) continue;
    const ids = await look.approvedProductsOf(supplierId);
    await pool(ids, 6, async (productId) => {
      await call(admin, "product.delist", { productId, note: "Preview data: replaced by products with colour variants" });
      delisted++;
      if (delisted % 50 === 0) console.log(`  delisted ${delisted}`);
    });
  }

  // 2. 基础示例商品加颜色规格：商家改商品（退回草稿）→ 盖章 → 平台审核，和真实商家改商品一样
  let enriched = 0;
  let added = 0;
  for (const s of SEED) {
    if (s.pendingReview || Date.now() >= deadline) continue;
    const supplierId = await look.supplierOf(s.email);
    if (!supplierId) continue;
    for (const p of s.products) {
      if (p.pendingReview || Date.now() >= deadline) continue;
      const productId = await look.productByTitle(supplierId, p.title.en!);
      if (!productId) continue;
      const t = await signIn(s.email);
      const current = (await get<{ product: { status: string }; skus: SkuRow[] }>(t, "product.get", { productId })).skus;
      if (current.length > p.skus.length) continue; // 已经加过
      let changed = false;
      const used = new Set(current.map((k) => k.attributes.color).filter(Boolean));
      for (const k of p.skus) {
        const variants = VARIANTS.filter((v) => v.base === k.images[0]);
        if (!variants.length) continue;
        const row = current.find((r) => JSON.stringify(r.attributes) === JSON.stringify(k.attributes));
        // 变体图的第一张就是原图的颜色（色相不变或"经典"色调），用它给原来那个规格起颜色名
        const [first, ...rest] = variants;
        if (row && !row.attributes.color) {
          const facts = row.facts.filter((f) => f.key !== "schema:color").map(({ key, value, unit }) => ({ key, value, ...(unit ? { unit } : {}) }));
          await call(t, "product.declareSku", { productId, skuId: row.id, attributes: { color: first!.variant.en }, facts: [...facts, { key: "schema:color", value: first!.variant }], mediaIds: row.media_ids ?? [] });
          used.add(first!.variant.en!);
          changed = true;
        }
        for (const v of rest) {
          if (used.has(v.variant.en!)) continue;
          used.add(v.variant.en!);
          const { mediaId } = await call<{ mediaId: string }>(t, "product.addMedia", { productId, role: "image", sha256: await upload(t, `preview-assets/${v.file}`, "image/jpeg") });
          const facts = k.facts.filter((f) => f.key !== "schema:color").concat([{ key: "schema:color", value: v.variant }]);
          const { skuId } = await call<{ skuId: string }>(t, "product.declareSku", { productId, attributes: { color: v.variant.en }, facts, mediaIds: [mediaId] });
          // 不同颜色的出厂价在原价上下浮动一点（同一个颜色每次都一样）
          const cny = (Number(k.cny) * (0.95 + 0.15 * jitter(v.file))).toFixed(2);
          await call(t, "product.recordCost", { productId, skuId, currency: "CNY", amount: cny, moq: k.moq, leadTimeDays: k.days });
          added++;
          changed = true;
        }
      }
      if (!changed) continue;
      const pp = await get<{ contentHash: string; missing: string[] }>(t, "product.attestationPreview", { productId });
      if (pp.missing.length) throw new Error(`${productId} missing ${pp.missing.join(",")}`);
      await call(t, "product.attest", { productId, contentHash: pp.contentHash });
      await call(admin, "product.review", { productId, decision: "approve" });
      enriched++;
      console.log(`  ${p.title.en}: ${used.size} colours`);
    }
  }
  return { delisted, enriched, added };
}

type Generated = {
  key: string;
  factory: number;
  category: string;
  title: L;
  description: L;
  material: L;
  dimsCm: { width: number; height: number; depth: number };
  weightKg: string;
  moq: number;
  days: number;
  skus: { color: L; file: string; cny: string }[];
};

/** 生成的示例目录（preview-catalog/catalog.json）；没生成过时返回 null */
export function generatedCatalog(): Generated[] | null {
  const f = dir("preview-catalog/catalog.json");
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Generated[]) : null;
}

/** 写入生成的示例商品：起草 → 每个颜色一个规格（图片、事实、出厂价）→ 盖章 → 平台审核。中途停下的下次接着做 */
export async function seedGenerated(app: App, lastCode: (email: string) => string | undefined, look: PreviewLookup, items: Generated[], deadline = Number.POSITIVE_INFINITY) {
  const { call, get, signIn, upload, pool } = client(app, lastCode, deadline);
  const admin = await signIn("admin@maollar.dev");
  const live = new Map<number, Map<string, { id: string; status: string }>>();
  const supplierIds = new Map<number, string>();
  for (const [i, f] of SUPPLIERS.entries()) {
    const id = await look.supplierOf(f.email);
    if (!id) continue;
    supplierIds.set(i + 1, id);
    live.set(i + 1, new Map((await look.liveProductsOf(id)).map((p) => [p.title, p])));
  }
  let created = 0;
  let skipped = 0;
  await pool(items, 6, async (g) => {
    const supplierId = supplierIds.get(g.factory);
    if (!supplierId) return;
    const existing = live.get(g.factory)!.get(g.title.en!);
    if (existing?.status === "approved") {
      skipped++;
      return;
    }
    const t = await signIn(SUPPLIERS[g.factory - 1]!.email);
    let productId = existing?.id;
    if (!productId) productId = (await call<{ productId: string }>(t, "product.draft", { supplierId, title: g.title, category: g.category, description: g.description })).productId;
    let status = existing?.status ?? "draft";
    if (status === "draft" || status === "rejected") {
      const have = new Set((await get<{ skus: SkuRow[] }>(t, "product.get", { productId })).skus.map((k) => k.attributes.color));
      for (const k of g.skus) {
        if (have.has(k.color.en)) continue;
        const { mediaId } = await call<{ mediaId: string }>(t, "product.addMedia", { productId, role: "image", sha256: await upload(t, `preview-catalog/${k.file}`, "image/jpeg") });
        const facts = [
          { key: "schema:material", value: g.material },
          { key: "schema:color", value: k.color },
          { key: "schema:width", value: String(g.dimsCm.width), unit: "CMT" },
          { key: "schema:height", value: String(g.dimsCm.height), unit: "CMT" },
          { key: "schema:depth", value: String(g.dimsCm.depth), unit: "CMT" },
          { key: "x:packageWeight", value: g.weightKg, unit: "KGM" },
          { key: "schema:countryOfOrigin", value: "CN" },
        ];
        const { skuId } = await call<{ skuId: string }>(t, "product.declareSku", { productId, attributes: { color: k.color.en }, facts, mediaIds: [mediaId] });
        await call(t, "product.recordCost", { productId, skuId, currency: "CNY", amount: k.cny, moq: g.moq, leadTimeDays: g.days });
      }
      const pp = await get<{ contentHash: string; missing: string[] }>(t, "product.attestationPreview", { productId });
      if (pp.missing.length) throw new Error(`${g.key} missing ${pp.missing.join(",")}`);
      await call(t, "product.attest", { productId, contentHash: pp.contentHash });
      status = "attested";
    }
    if (status === "attested") await call(admin, "product.review", { productId, decision: "approve" });
    created++;
    if (created % 20 === 0) console.log(`  added ${created} generated products`);
  });
  return { created, skipped };
}
