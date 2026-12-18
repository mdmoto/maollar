/**
 * 预览环境的批量示例目录：在基础示例（dev-seed.ts）之外，再加到约 500 件商品，用来感受翻页和瀑布流。
 *
 * 商品由基础示例的商品派生：换颜色或色调（图片在 preview-assets，由脚本生成）、换包装件数，
 * 价格按件数和固定折扣现算，仍然走零利润定价。全部通过公开接口写入，和真实商家、管理员走同一条路径。
 * 商家是 6 家"示例工厂"，名字里写明是示例，避免被当成真实商家。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SEED } from "./dev-seed.js";

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };
type L = Record<string, string>;
type Variant = { file: string; base: string; variant: L };

const dir = (name: string) => fileURLToPath(new URL(`./${name}`, import.meta.url));
const VARIANTS = JSON.parse(readFileSync(dir("preview-assets/variants.json"), "utf8")) as Variant[];
const PACKS = [1, 2, 3, 4, 5, 6];
const packTitle = (n: number): L => ({ en: `pack of ${n}`, zh: `${n} 件装`, th: `แพ็ค ${n} ชิ้น`, ar: `عبوة من ${n}` });
const join = (a: L, b: L, sep: string) => Object.fromEntries(Object.keys(a).map((k) => [k, `${a[k]}${k === "zh" ? "，" : sep}${b[k] ?? b.en}`]));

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

/**
 * existing(email)：这家示例工厂已经建好时返回它的 supplierId（再次运行时复用，不重复邀请）。
 */
export async function seedBulk(
  app: App,
  lastCode: (email: string) => string | undefined,
  need: number,
  existing: (email: string) => Promise<string | null>,
  deadline = Number.POSITIVE_INFINITY,
) {
  if (need <= 0) return 0;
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
  /** 登录；同一邮箱一分钟内只能要一次验证码，被限流时等一会儿再要 */
  async function signIn(email: string) {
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
  }
  const uploaded = new Map<string, Promise<string>>();
  function upload(token: string, path: string, mime: string) {
    const cacheKey = `${token}:${path}`;
    let p = uploaded.get(cacheKey);
    if (!p) {
      p = (async () => {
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
      })();
      uploaded.set(cacheKey, p);
    }
    return p;
  }

  // 1. 示例工厂：邀请、入驻、资料、审核通过、运费设置
  const admin = await signIn("admin@maollar.dev");
  const factories: { supplierId: string; token: string }[] = [];
  for (const s of SUPPLIERS) {
    const had = await existing(s.email);
    if (had) {
      factories.push({ supplierId: had, token: await signIn(s.email) });
      continue;
    }
    const { supplierId } = await call<{ supplierId: string }>(admin, "supplier.invite", { email: s.email });
    const token = await signIn(s.email);
    await call(token, "supplier.join", { supplierId });
    await call(token, "supplier.updateProfile", { supplierId, companyName: s.zh, companyNameEn: s.en, province: "浙江", city: "义乌", categories: ["home.kitchen", "home.textiles", "fashion"] });
    await call(token, "supplier.addDocument", { supplierId, docType: "business_license", sha256: await upload(token, "dev-assets/report.pdf", "application/pdf") });
    const sp = await get<{ contentHash: string }>(token, "supplier.attestationPreview", { supplierId });
    await call(token, "supplier.attest", { supplierId, contentHash: sp.contentHash });
    await call(admin, "supplier.review", { supplierId, decision: "approve" });
    for (const market of ["US", "TH", "SA"]) await call(token, "supplier.setShipping", { supplierId, market, rule: { mode: "platform", carrier: "4px", handlingDays: 2 } });
    factories.push({ supplierId, token });
  }

  // 2. 商品清单：每张变体图 × 包装件数
  type Plan = { title: L; description: L; category: string; image: string; facts: unknown[]; cny: string; moq: number; days: number };
  const plans: Plan[] = [];
  for (const pack of PACKS) {
    for (const v of VARIANTS) {
      const base = SEED.flatMap((s) => (s.pendingReview ? [] : s.products))
        .filter((p) => !p.pendingReview)
        .flatMap((p) => p.skus.map((k) => ({ p, k })))
        .find(({ k }) => k.images[0] === v.base);
      if (!base) continue;
      const { p, k } = base;
      let title = join(p.title, v.variant, " — ");
      if (pack > 1) title = join(title, packTitle(pack), ", ");
      const facts = k.facts.map((f) => {
        if (f.key === "schema:color") return { ...f, value: v.variant };
        if (f.key === "x:packageWeight" && pack > 1) return { ...f, value: (Number(f.value) * pack).toFixed(2) };
        return f;
      });
      const unit = Number(k.cny) * (0.9 + 0.25 * jitter(v.file));
      const cny = (unit * pack * (pack > 1 ? 0.92 : 1)).toFixed(2);
      plans.push({ title, description: p.description, category: p.category, image: `preview-assets/${v.file}`, facts, cny, moq: 1, days: k.days });
    }
  }
  const todo = plans.slice(0, need);

  // 3. 并发写入：每件商品依次 草稿 → 图片 → SKU → 成本 → 盖章 → 审核
  let done = 0;
  let next = 0;
  async function worker() {
    while (next < todo.length && Date.now() < deadline) {
      const i = next++;
      const plan = todo[i]!;
      const f = factories[i % factories.length]!;
      const { productId } = await call<{ productId: string }>(f.token, "product.draft", { supplierId: f.supplierId, title: plan.title, category: plan.category, description: plan.description });
      const { mediaId } = await call<{ mediaId: string }>(f.token, "product.addMedia", { productId, role: "image", sha256: await upload(f.token, plan.image, "image/jpeg") });
      const { skuId } = await call<{ skuId: string }>(f.token, "product.declareSku", { productId, attributes: {}, facts: plan.facts, mediaIds: [mediaId] });
      await call(f.token, "product.recordCost", { productId, skuId, currency: "CNY", amount: plan.cny, moq: plan.moq, leadTimeDays: plan.days });
      const pp = await get<{ contentHash: string; missing: string[] }>(f.token, "product.attestationPreview", { productId });
      if (pp.missing.length) throw new Error(`${productId} missing ${pp.missing.join(",")}`);
      await call(f.token, "product.attest", { productId, contentHash: pp.contentHash });
      await call(admin, "product.review", { productId, decision: "approve" });
      done++;
      if (done % 50 === 0) console.log(`  ${done}/${todo.length}`);
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  return done;
}
