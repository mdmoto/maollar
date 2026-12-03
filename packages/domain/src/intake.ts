import type { Actor, Db } from "@maollar/core";
import { canonicalJson } from "@maollar/shared";
import { z } from "zod";
import { DomainError, eventInput, localized, requireSupplier } from "./common.js";
import type { DomainKernel } from "./kernel.js";
import { checkFact, FACT_KEYS, fact, factShape, getProduct, PRODUCT_STREAM, productCommands, requiredFactsFor, type FxProvider } from "./product.js";
import { getSupplier } from "./supplier.js";

/**
 * 素材识别：平台的 AI 读取商家丢进来的素材（文字、链接、照片、视频、表格），
 * 产出买家端 AI 需要的结构化商品；结果以 ai_inferred 写入，等商家确认。
 *
 * 大模型可插拔：实现 ListingExtractor 即可，业务流程不变。选型见 docs/05 待确认事项。
 */

export const BUYER_LANGUAGES = ["en", "th", "ar", "zh"] as const;

export type IntakeMaterial =
  | { kind: "text"; text: string }
  | { kind: "url"; url: string }
  | { kind: "file"; role: "source" | "image" | "video"; sha256: string; mime: string; load(): Promise<Uint8Array> };

export type ExtractionRequest = {
  supplier: { companyName: string | null; categories: string[] };
  /** 已有的商品详情（再次识别时作为参考） */
  product: { title: Record<string, string>; category: string; description: Record<string, string> } | null;
  materials: IntakeMaterial[];
  /** 标题和描述必须覆盖的语言 */
  languages: readonly string[];
  /** 每个规格必须给出的事实 */
  requiredFacts: string[];
  /** 可用的事实词表（schema.org / GS1 / x:*）及单位 */
  factVocabulary: typeof FACT_KEYS;
};

export const extractionSchema = z.object({
  model: z.object({ provider: z.string().min(1).max(50), name: z.string().min(1).max(100) }),
  title: localized(200),
  category: z.string().regex(/^[a-z0-9]+(\.[a-z0-9-]+)*$/),
  description: localized(8000),
  skus: z
    .array(
      z.object({
        attributes: z.record(z.string().regex(/^[a-z][a-zA-Z0-9]*$/), z.string().min(1).max(100)),
        facts: z.array(factShape.omit({ provenance: true }).superRefine(checkFact)).max(100),
        cost: z
          .object({
            currency: z.string().length(3),
            amount: z.string().regex(/^\d+(\.\d{1,8})?$/),
            moq: z.number().int().min(1),
            leadTimeDays: z.number().int().min(0).max(365),
          })
          .optional(),
      }),
    )
    .min(1)
    .max(50),
  /** 识别中不确定、需要商家留意的地方 */
  warnings: z.array(z.string().max(300)).max(50),
});
export type Extraction = z.infer<typeof extractionSchema>;

export interface ListingExtractor {
  extract(request: ExtractionRequest): Promise<Extraction>;
}

/** 识别完成的审计记录：哪个模型、用了哪些素材、有哪些提醒 */
export const intakeEvents = {
  IntakeCompleted: z
    .object({
      productId: z.string(),
      provider: z.string().max(50),
      model: z.string().max(100),
      materials: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(200),
      skuIds: z.array(z.string()).max(50),
      warnings: z.array(z.string().max(300)).max(50),
    })
    .strict(),
};

type PrivateRef = { storageKey?: string; url?: string; text?: string };

/** 读取商品的全部素材（私密部分已被依法删除的素材会被跳过） */
async function materialsOf(db: Db, productId: string, load: (storageKey: string) => Promise<Uint8Array>): Promise<IntakeMaterial[]> {
  const { rows } = await db.query<{ type: string; public: unknown; payload: unknown }>(
    `SELECT e.type, e.public, p.payload FROM events e LEFT JOIN event_private p ON p.seq = e.seq
      WHERE e.stream_type = $1 AND e.stream_id = $2 AND e.type IN ('ProductSourceAdded', 'ProductMediaAdded', 'ProductMediaRemoved')
      ORDER BY e.seq`,
    [PRODUCT_STREAM, productId],
  );
  const parse = <T>(v: unknown) => (typeof v === "string" ? JSON.parse(v) : v) as T;
  const removed = new Set(rows.filter((r) => r.type === "ProductMediaRemoved").map((r) => parse<{ mediaId: string }>(r.public).mediaId));
  const out: IntakeMaterial[] = [];
  for (const r of rows) {
    const pub = parse<Record<string, string>>(r.public);
    const priv = r.payload ? parse<PrivateRef>(r.payload) : null;
    if (!priv || r.type === "ProductMediaRemoved") continue;
    if (r.type === "ProductMediaAdded" && removed.has(pub.mediaId!)) continue;
    if (priv.text) out.push({ kind: "text", text: priv.text });
    else if (priv.url) out.push({ kind: "url", url: priv.url });
    else if (priv.storageKey) {
      const key = priv.storageKey;
      out.push({
        kind: "file",
        role: r.type === "ProductMediaAdded" ? (pub.role as "image" | "video") : "source",
        sha256: pub.sha256!,
        mime: pub.mime ?? "application/octet-stream",
        load: () => load(key),
      });
    }
  }
  return out;
}

/**
 * 运行一次识别并把结果写成商品事件（以平台 AI 的身份、凭商家签发的授权凭证）。
 * 同属性的规格会更新原规格，不会重复创建；商家手工添加的其他规格保持不变。
 */
export async function runIntake(
  db: Db,
  kernel: DomainKernel,
  deps: { extractor: ListingExtractor; fx: FxProvider; load(storageKey: string): Promise<Uint8Array> },
  agent: Actor,
  productId: string,
) {
  if (agent.kind !== "agent") throw new DomainError("FORBIDDEN", "intake runs as an agent");
  const product = await getProduct(db, productId);
  requireSupplier(agent, product.supplierId!);
  if (product.status !== "draft" && product.status !== "rejected") {
    throw new DomainError("INVALID_STATE", `product is ${product.status}; revise it before running intake again`);
  }
  const supplier = await getSupplier(db, product.supplierId!);
  const materials = await materialsOf(db, productId, deps.load);
  if (materials.length === 0) throw new DomainError("INCOMPLETE", "add some material first (text, link, photo or file)");

  const raw = await deps.extractor.extract({
    supplier: { companyName: (supplier.profile?.companyName as string) ?? null, categories: (supplier.profile?.categories as string[]) ?? [] },
    product: product.details,
    materials,
    languages: BUYER_LANGUAGES,
    requiredFacts: requiredFactsFor(product.details?.category ?? ""),
    factVocabulary: FACT_KEYS,
  });
  const parsed = extractionSchema.safeParse(raw);
  if (!parsed.success) throw new DomainError("INCOMPLETE", "the model returned an invalid listing", { issues: parsed.error.issues });
  const x = parsed.data;

  const cmds = productCommands(kernel, deps.fx);
  await cmds.revise(db, agent, { productId, title: x.title, category: x.category, description: x.description });

  const byAttributes = new Map([...product.skus.entries()].map(([id, k]) => [canonicalJson(k.attributes), id]));
  const skuIds: string[] = [];
  for (const sku of x.skus) {
    const existing = byAttributes.get(canonicalJson(sku.attributes));
    const { skuId } = await cmds.declareSku(db, agent, { productId, ...(existing ? { skuId: existing } : {}), attributes: sku.attributes, facts: sku.facts as never });
    if (sku.cost) await cmds.recordCost(db, agent, { productId, skuId, ...sku.cost });
    skuIds.push(skuId);
  }

  const after = await getProduct(db, productId);
  await kernel.commit(
    db,
    eventInput(agent, PRODUCT_STREAM, productId, after.version, "IntakeCompleted", {
      productId,
      provider: x.model.provider,
      model: x.model.name,
      materials: materials.flatMap((m) => (m.kind === "file" ? [m.sha256] : [])),
      skuIds,
      warnings: x.warnings,
    }),
  );
  return { skuIds, warnings: x.warnings, model: x.model };
}

/** 平台 AI 替这个商家办事的有效授权凭证；没有则需要商家先授权 */
export async function intakeMandate(db: Db, supplierId: string, agentId: string) {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM mandates_view
      WHERE principal = $1 AND agent_id = $2 AND revoked_at IS NULL AND expires_at > now() AND scopes ? 'catalog.write'
      ORDER BY issued_seq DESC LIMIT 1`,
    [`supplier:${supplierId}`, agentId],
  );
  return rows[0]?.id ?? null;
}
