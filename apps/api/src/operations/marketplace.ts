import type { Actor } from "@maollar/core";
import {
  getCatalogProduct,
  domainKernel,
  productCommands,
  searchProducts,
  relatedProducts,
  suggestSearch,
  supplierCommands,
  type CommandOptions,
} from "@maollar/domain";
import { z } from "zod/v4";
import { sha256Hex } from "@maollar/shared";
import { ownedFile } from "../files/service.js";
import { ApiError, defineOperation, type OpContext } from "../protocol/registry.js";

/**
 * 供应商入驻与商品上架的操作。设计目标：AI 完成所有虚拟世界的工作，人只做"确认属实"。
 * 写操作对商家本人（supplier）和替商家代办的 AI（agent，onBehalfOf = supplier:{id}）开放；
 * 确认属实（*.attest）只接受商家本人。
 */

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/).describe("SHA-256 of the file, lowercase hex");
const localized = (max: number) =>
  z.record(z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/), z.string().min(1).max(max)).describe("Text by language code, e.g. {\"zh\": \"…\", \"en\": \"…\"}");
const category = z.string().regex(/^[a-z0-9]+(\.[a-z0-9-]+)*$/).describe("Dotted category code, e.g. home.kitchen.drinkware");
const seqOut = { seq: z.number().int(), replayed: z.boolean().optional() };

const SUPPLIER_WRITERS = ["supplier", "agent"] as const;

function actorOf(ctx: OpContext): Actor {
  if (!ctx.actor) throw new ApiError(401, "UNAUTHENTICATED", "authentication required");
  return ctx.actor;
}

/** 同一幂等键重试时直接返回第一次的结果（业务状态已变化，不能再执行一遍） */
async function once<T extends object>(ctx: OpContext, run: (opts: CommandOptions) => Promise<T>) {
  const actor = actorOf(ctx);
  const key = ctx.idempotencyKey;
  if (key) {
    const { rows } = await ctx
      .db()
      .query<{ seq: number | string; public: Record<string, unknown> | string }>(
        "SELECT seq, public FROM events WHERE idempotency_scope = $1 AND idempotency_key = $2",
        [`${actor.kind}:${actor.id}`, key],
      );
    const hit = rows[0];
    if (hit) {
      const pub = typeof hit.public === "string" ? JSON.parse(hit.public) : hit.public;
      const ids = Object.fromEntries(Object.entries(pub).filter(([k]) => k.endsWith("Id") || k === "costUsd"));
      return { ...ids, seq: Number(hit.seq), replayed: true } as unknown as T;
    }
  }
  return run({ idempotencyKey: key, idempotencyChecked: Boolean(key) });
}

const suppliers = () => supplierCommands(domainKernel);
const products = (ctx: OpContext) => productCommands(domainKernel, ctx.services.fx);

// ---------- 供应商 ----------

export const supplierInvite = defineOperation({
  id: "supplier.invite",
  kind: "command",
  audience: ["partner", "admin"],
  summary: { en: "Invite a supplier by e-mail. The e-mail is kept private.", zh: "按邮箱邀请供应商，邮箱只存私密部分。" },
  input: z.object({ email: z.email().max(200) }),
  output: z.object({ supplierId: id, ...seqOut }),
  handler: (input, ctx) => once(ctx, (o) => suppliers().invite(ctx.db(), actorOf(ctx), input, o)),
});

export const supplierJoin = defineOperation({
  id: "supplier.join",
  kind: "command",
  audience: ["supplier"],
  summary: { en: "Accept the invitation.", zh: "接受邀请。" },
  input: z.object({ supplierId: id }),
  output: z.object(seqOut),
  handler: (input, ctx) => once(ctx, (o) => suppliers().join(ctx.db(), actorOf(ctx), input, o)),
});

export const supplierUpdateProfile = defineOperation({
  id: "supplier.updateProfile",
  kind: "command",
  audience: SUPPLIER_WRITERS,
  scope: "catalog.write",
  summary: {
    en: "Write the supplier profile, typically extracted by AI from the business licence and the supplier's own words. Contact details stay private.",
    zh: "写入供应商资料，通常由 AI 从营业执照和商家的描述中提取。联系方式只存私密部分。",
  },
  input: z.object({
    supplierId: id,
    companyName: z.string().min(1).max(200),
    companyNameEn: z.string().min(1).max(200).optional(),
    province: z.string().min(1).max(50),
    city: z.string().min(1).max(50),
    categories: z.array(category).max(20),
    description: z.string().max(4000).optional(),
    contact: z
      .object({ name: z.string().max(100).optional(), phone: z.string().max(50).optional(), email: z.email().optional(), address: z.string().max(300).optional() })
      .optional(),
  }),
  output: z.object(seqOut),
  handler: (input, ctx) => once(ctx, (o) => suppliers().updateProfile(ctx.db(), actorOf(ctx), input, o)),
});

/** 文件先上传（PUT /v1/files/{sha256} 或 files.uploadBase64），这里只需引用哈希 */
const fileRef = { sha256: sha256.describe("SHA-256 of a file already uploaded by this supplier") };

export const supplierAddDocument = defineOperation({
  id: "supplier.addDocument",
  kind: "command",
  audience: SUPPLIER_WRITERS,
  scope: "catalog.write",
  summary: { en: "Attach a business document (licence, certificates, factory photos). Only its hash is public.", zh: "添加证件（营业执照、证书、工厂照片），公开日志只记哈希。" },
  input: z.object({
    supplierId: id,
    docType: z.enum(["business_license", "export_license", "brand_authorization", "quality_certificate", "factory_photo", "other"]),
    ...fileRef,
  }),
  output: z.object({ documentId: id, ...seqOut }),
  async handler(input, ctx) {
    const f = await ownedFile(ctx, input.sha256);
    return once(ctx, (o) => suppliers().addDocument(ctx.db(), actorOf(ctx), { ...input, mime: f.mime, bytes: f.bytes, storageKey: f.storageKey }, o));
  },
});

const attestationOut = z.object({ content: z.unknown(), contentHash: sha256, missing: z.array(z.string()), status: z.string().optional() });

export const supplierAttestationPreview = defineOperation({
  id: "supplier.attestationPreview",
  kind: "query",
  audience: ["supplier", "agent", "admin"],
  scope: "catalog.write",
  summary: {
    en: "What the supplier is about to confirm, its content hash, and anything still missing.",
    zh: "商家将要确认的内容、内容哈希，以及还缺什么。",
  },
  input: z.object({ supplierId: id }),
  output: attestationOut,
  handler: (input, ctx) => suppliers().attestationPreview(ctx.db(), actorOf(ctx), input.supplierId),
});

export const supplierAttest = defineOperation({
  id: "supplier.attest",
  kind: "command",
  audience: ["supplier"],
  summary: {
    en: "The supplier personally confirms the profile is true and submits it for review. Agents cannot attest.",
    zh: "商家本人确认资料属实并提交审核。AI 不能代为确认。",
  },
  input: z.object({ supplierId: id, contentHash: sha256 }),
  output: z.object(seqOut),
  handler: (input, ctx) => once(ctx, (o) => suppliers().attest(ctx.db(), actorOf(ctx), input, o)),
});

const review = z.object({ decision: z.enum(["approve", "reject"]), reasonCode: z.string().regex(/^[A-Z_]{2,40}$/).optional(), note: z.string().max(1000).optional() });

export const supplierReview = defineOperation({
  id: "supplier.review",
  kind: "command",
  audience: ["admin"],
  summary: { en: "Approve or reject a supplier.", zh: "审核供应商。" },
  input: review.extend({ supplierId: id }),
  output: z.object(seqOut),
  handler: (input, ctx) => once(ctx, (o) => suppliers().review(ctx.db(), actorOf(ctx), input, o)),
});

// ---------- 商品 ----------

const productDetails = { title: localized(200), category, description: localized(8000) };

export const productDraft = defineOperation({
  id: "product.draft",
  kind: "command",
  audience: SUPPLIER_WRITERS,
  scope: "catalog.write",
  summary: {
    en: "Start a product from whatever the supplier provided. Write titles and descriptions in every buyer language you can.",
    zh: "根据商家提供的素材新建商品草稿。标题和描述尽量写全买家语言。",
  },
  input: z.object({ supplierId: id, ...productDetails }),
  output: z.object({ productId: id, ...seqOut }),
  handler: (input, ctx) => once(ctx, (o) => products(ctx).draft(ctx.db(), actorOf(ctx), input, o)),
});

export const productRevise = defineOperation({
  id: "product.revise",
  kind: "command",
  audience: SUPPLIER_WRITERS,
  scope: "catalog.write",
  summary: { en: "Replace title, category and description. A listed product returns to draft until re-attested.", zh: "修改标题、品类和描述。已上架商品会退回草稿，需重新确认。" },
  input: z.object({ productId: id, ...productDetails }),
  output: z.object(seqOut),
  handler: (input, ctx) => once(ctx, (o) => products(ctx).revise(ctx.db(), actorOf(ctx), input, o)),
});

export const productAddSource = defineOperation({
  id: "product.addSource",
  kind: "command",
  audience: SUPPLIER_WRITERS,
  scope: "catalog.write",
  summary: {
    en: "Record raw material the supplier dropped in: a file, a link to their own listing, or a message. Kept private; only its hash is public.",
    zh: "记录商家丢进来的原始素材：文件、自家商品链接或一段话。内容私密，公开日志只记哈希。",
  },
  input: z.object({
    productId: id,
    kind: z.enum(["file", "url", "text"]),
    sha256: sha256.optional().describe("For kind=file: an uploaded file"),
    url: z.url().optional().describe("For kind=url"),
    text: z.string().max(20000).optional().describe("For kind=text: the supplier's own words"),
  }),
  output: z.object({ sourceId: id, ...seqOut }),
  async handler(input, ctx) {
    let ref: { sha256: string; storageKey?: string; url?: string; text?: string };
    if (input.kind === "file") {
      if (!input.sha256) throw new ApiError(400, "INVALID_INPUT", "sha256 is required for kind=file");
      ref = { sha256: input.sha256, storageKey: (await ownedFile(ctx, input.sha256)).storageKey };
    } else if (input.kind === "url") {
      if (!input.url) throw new ApiError(400, "INVALID_INPUT", "url is required for kind=url");
      ref = { sha256: await sha256Hex(input.url), url: input.url };
    } else {
      if (!input.text) throw new ApiError(400, "INVALID_INPUT", "text is required for kind=text");
      ref = { sha256: await sha256Hex(input.text), text: input.text };
    }
    return once(ctx, (o) => products(ctx).addSource(ctx.db(), actorOf(ctx), { productId: input.productId, kind: input.kind, ...ref }, o));
  },
});

export const productAddMedia = defineOperation({
  id: "product.addMedia",
  kind: "command",
  audience: SUPPLIER_WRITERS,
  scope: "catalog.write",
  summary: {
    en: "Add a photo or video. Images edited by an agent must give derivedFrom, the hash of the supplier's original.",
    zh: "添加图片或视频。AI 处理过的图片必须填 derivedFrom（商家原图的哈希）。",
  },
  input: z.object({
    productId: id,
    role: z.enum(["image", "video"]),
    ...fileRef,
    derivedFrom: sha256.optional(),
    edit: z.string().max(200).optional().describe("What was changed, e.g. 'background removed'"),
  }),
  output: z.object({ mediaId: id, ...seqOut }),
  async handler(input, ctx) {
    const f = await ownedFile(ctx, input.sha256);
    if (!f.mime.startsWith(`${input.role}/`)) throw new ApiError(422, "INVALID_INPUT", `file is ${f.mime}, not an ${input.role}`);
    return once(ctx, (o) => products(ctx).addMedia(ctx.db(), actorOf(ctx), { ...input, mime: f.mime, bytes: f.bytes, storageKey: f.storageKey }, o));
  },
});

export const productRemoveMedia = defineOperation({
  id: "product.removeMedia",
  kind: "command",
  audience: SUPPLIER_WRITERS,
  scope: "catalog.write",
  summary: { en: "Remove a photo or video.", zh: "删除图片或视频。" },
  input: z.object({ productId: id, mediaId: id }),
  output: z.object(seqOut),
  handler: (input, ctx) => once(ctx, (o) => products(ctx).removeMedia(ctx.db(), actorOf(ctx), input, o)),
});

const factIn = z.object({
  key: z.string().regex(/^(schema|gs1|x):[A-Za-z][A-Za-z0-9]*$/).describe("schema.org / GS1 property, or x:* for custom"),
  value: z.union([z.string().min(1).max(500), localized(500)]),
  unit: z.string().regex(/^[A-Z0-9]{2,3}$/).optional().describe("UN/CEFACT unit code, e.g. KGM, CMT, MLT"),
  confidence: z.number().int().min(0).max(100).optional(),
});

export const productDeclareSku = defineOperation({
  id: "product.declareSku",
  kind: "command",
  audience: SUPPLIER_WRITERS,
  scope: "catalog.write",
  summary: {
    en: "Declare one variant with its attributes and facts. Always include x:packageWeight and schema:countryOfOrigin. Re-declaring an skuId replaces it.",
    zh: "声明一个规格的属性和事实，必须包含 x:packageWeight 和 schema:countryOfOrigin。同一 skuId 再次声明即替换。",
  },
  input: z.object({
    productId: id,
    skuId: id.optional(),
    attributes: z.record(z.string().regex(/^[a-z][a-zA-Z0-9]*$/), z.string().min(1).max(100)).describe("Variant attributes, e.g. {\"color\": \"silver\"}"),
    facts: z.array(factIn).max(100),
    mediaIds: z.array(id).max(20).optional(),
  }),
  output: z.object({ skuId: id, ...seqOut }),
  handler: (input, ctx) => once(ctx, (o) => products(ctx).declareSku(ctx.db(), actorOf(ctx), input as never, o)),
});

export const productRemoveSku = defineOperation({
  id: "product.removeSku",
  kind: "command",
  audience: SUPPLIER_WRITERS,
  scope: "catalog.write",
  summary: { en: "Remove a variant.", zh: "删除一个规格。" },
  input: z.object({ productId: id, skuId: id }),
  output: z.object(seqOut),
  handler: (input, ctx) => once(ctx, (o) => products(ctx).removeSku(ctx.db(), actorOf(ctx), input, o)),
});

export const productRecordCost = defineOperation({
  id: "product.recordCost",
  kind: "command",
  audience: SUPPLIER_WRITERS,
  scope: "catalog.write",
  summary: {
    en: "Record the supplier's ex-factory price in their own currency; the platform converts to USD at a fixed rate. The retail price is derived from it with zero profit.",
    zh: "记录商家出厂价（可用人民币），平台按当时汇率换算并固定，零利润售价由此计算。",
  },
  input: z.object({
    productId: id,
    skuId: id,
    currency: z.string().length(3),
    amount: z.string().regex(/^\d+(\.\d{1,8})?$/),
    moq: z.number().int().min(1),
    leadTimeDays: z.number().int().min(0).max(365),
  }),
  output: z.object({ costUsd: z.string(), ...seqOut }),
  handler: (input, ctx) => once(ctx, (o) => products(ctx).recordCost(ctx.db(), actorOf(ctx), input, o)),
});

export const productAttachEvidence = defineOperation({
  id: "product.attachEvidence",
  kind: "command",
  audience: SUPPLIER_WRITERS,
  scope: "catalog.write",
  summary: { en: "Attach proof of authenticity for a variant: test report, certificate, factory video, sample photo.", zh: "为规格添加真实性证据：检测报告、证书、工厂视频、样品照片。" },
  input: z.object({
    productId: id,
    skuId: id,
    kind: z.enum(["test_report", "certificate", "factory_video", "invoice", "sample_photo", "other"]),
    factKeys: z.array(z.string()).max(50).describe("Facts this evidence supports"),
    ...fileRef,
  }),
  output: z.object({ evidenceId: id, ...seqOut }),
  async handler(input, ctx) {
    const f = await ownedFile(ctx, input.sha256);
    return once(ctx, (o) => products(ctx).attachEvidence(ctx.db(), actorOf(ctx), { ...input, mime: f.mime, bytes: f.bytes, storageKey: f.storageKey }, o));
  },
});

export const productAttestationPreview = defineOperation({
  id: "product.attestationPreview",
  kind: "query",
  audience: ["supplier", "agent", "admin"],
  scope: "catalog.write",
  summary: {
    en: "What the supplier is about to confirm, its content hash, and what buyer-side AI still needs.",
    zh: "商家将要确认的内容、内容哈希，以及买家端 AI 还需要的信息。",
  },
  input: z.object({ productId: id }),
  output: attestationOut,
  handler: (input, ctx) => products(ctx).attestationPreview(ctx.db(), actorOf(ctx), input.productId),
});

export const productAttest = defineOperation({
  id: "product.attest",
  kind: "command",
  audience: ["supplier"],
  summary: {
    en: "The supplier personally confirms the product content is true and submits it for review. The only step that needs a human.",
    zh: "商家本人确认商品内容属实并提交审核，这是唯一必须由人完成的一步。",
  },
  input: z.object({ productId: id, contentHash: sha256 }),
  output: z.object(seqOut),
  handler: (input, ctx) => once(ctx, (o) => products(ctx).attest(ctx.db(), actorOf(ctx), input, o)),
});

export const productReview = defineOperation({
  id: "product.review",
  kind: "command",
  audience: ["admin"],
  summary: { en: "Approve or reject a product; approval publishes zero-profit prices.", zh: "审核商品；通过时发布零利润价格。" },
  input: review.extend({ productId: id }),
  output: z.object({ ...seqOut, prices: z.array(z.object({ skuId: id, priceUsd: z.string(), version: z.number().int() })).optional() }),
  handler: (input, ctx) => once(ctx, (o) => products(ctx).review(ctx.db(), actorOf(ctx), input, o)),
});

export const productDelist = defineOperation({
  id: "product.delist",
  kind: "command",
  audience: ["supplier", "agent", "admin"],
  scope: "catalog.write",
  summary: {
    en: "Take a listed product off sale. It disappears from the catalog and can't be ordered; existing orders are unaffected. The supplier can relist it unless the platform delisted it.",
    zh: "下架在售商品：从目录消失、不能再下单，已有订单不受影响。商家下架的可以自己重新上架，平台下架的只能由平台重新上架。",
  },
  input: z.object({ productId: id, note: z.string().max(1000).optional() }),
  output: z.object(seqOut),
  handler: (input, ctx) => once(ctx, (o) => products(ctx).delist(ctx.db(), actorOf(ctx), input, o)),
});

export const productRelist = defineOperation({
  id: "product.relist",
  kind: "command",
  audience: ["supplier", "agent", "admin"],
  scope: "catalog.write",
  summary: {
    en: "Put a delisted product back on sale, unchanged. Prices are republished at today's rate.",
    zh: "把下架的商品原样重新上架，价格按当天汇率重新发布。",
  },
  input: z.object({ productId: id }),
  output: z.object(seqOut),
  handler: (input, ctx) => once(ctx, (o) => products(ctx).relist(ctx.db(), actorOf(ctx), input, o)),
});

export const productListMine = defineOperation({
  id: "product.listMine",
  kind: "query",
  audience: ["supplier", "agent"],
  scope: "catalog.write",
  summary: { en: "List the supplier's products with status.", zh: "列出商家的商品及状态。" },
  input: z.object({ supplierId: id }),
  output: z.object({ items: z.array(z.object({ productId: id, status: z.string(), title: z.record(z.string(), z.string()), category: z.string(), version: z.number().int() })) }),
  async handler(input, ctx) {
    const actor = actorOf(ctx);
    const own = (actor.kind === "supplier" && actor.id === input.supplierId) || (actor.kind === "agent" && actor.onBehalfOf === `supplier:${input.supplierId}`);
    if (!own) throw new ApiError(403, "FORBIDDEN", "not acting for this supplier");
    const { rows } = await ctx
      .db()
      .query<Record<string, unknown>>("SELECT id, status, title, category, version FROM products_view WHERE supplier_id = $1 ORDER BY updated_seq DESC", [input.supplierId]);
    return {
      items: rows.map((r) => ({
        productId: String(r.id),
        status: String(r.status),
        title: (typeof r.title === "string" ? JSON.parse(r.title) : r.title) as Record<string, string>,
        category: String(r.category),
        version: Number(r.version),
      })),
    };
  },
});

// ---------- 公开目录 ----------

const lang = z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/).default("en").describe("Buyer language: en, th, ar, zh …");

const catalogItem = z.object({
  productId: id,
  title: z.string(),
  category: z.string(),
  supplierId: id,
  supplierName: z.string(),
  location: z.string().describe("City, province, country of the factory"),
  fromPriceUsd: z.string().nullable(),
  skuCount: z.number().int(),
  image: z.string().nullable(),
  imageWidth: z.number().int().nullable().describe("Image width in pixels, when known"),
  imageHeight: z.number().int().nullable().describe("Image height in pixels, when known"),
});

export const catalogSearch = defineOperation({
  id: "catalog.search",
  kind: "query",
  audience: ["public"],
  summary: {
    en: "Search listed products. Matches across all languages, tolerates typos and common synonyms, and ranks by relevance. Prices are zero-profit; every fact carries its provenance.",
    zh: "搜索在售商品。跨语言匹配，容忍拼写错误和常见同义词，按相关度排序。价格为零利润，每条事实都带来源等级。",
  },
  input: z.object({
    q: z.string().max(200).optional(),
    category: category.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    after: z.string().regex(/^[A-Za-z0-9_~-]{1,64}$/).optional().describe("Cursor from the previous page"),
    lang,
  }),
  output: z.object({
    items: z.array(catalogItem),
    next: z.string().nullable(),
    approximate: z.boolean().optional().describe("True when no product matched every word, so products matching some of the words are shown"),
    related: z.array(catalogItem).optional().describe("Similar products, given on the first page when there are few results"),
  }),
  handler: (input, ctx) => searchProducts(ctx.db(), input, { mediaBaseUrl: ctx.services.mediaBaseUrl, lang: input.lang }),
});

export const catalogSuggest = defineOperation({
  id: "catalog.suggest",
  kind: "query",
  audience: ["public"],
  summary: { en: "Search-box suggestions: product names that match what has been typed so far, typos included.", zh: "搜索框联想：和已输入内容匹配的商品名（拼错也能联想）。" },
  input: z.object({ q: z.string().min(1).max(100), limit: z.coerce.number().int().min(1).max(10).default(8), lang }),
  output: z.object({
    suggestions: z.array(z.object({ text: z.string(), count: z.number().int(), productId: id, category: z.string() })),
  }),
  handler: (input, ctx) => suggestSearch(ctx.db(), input, { mediaBaseUrl: ctx.services.mediaBaseUrl, lang: input.lang }),
});

export const catalogRelated = defineOperation({
  id: "catalog.related",
  kind: "query",
  audience: ["public"],
  summary: { en: "Products related to a product: same category first, then the most similar names.", zh: "相关商品：先同类目，再按名称相似度。" },
  input: z.object({ productId: id, limit: z.coerce.number().int().min(1).max(24).default(12), lang }),
  output: z.object({ items: z.array(catalogItem) }),
  handler: (input, ctx) => relatedProducts(ctx.db(), input, { mediaBaseUrl: ctx.services.mediaBaseUrl, lang: input.lang }),
});

export const catalogGetProduct = defineOperation({
  id: "catalog.getProduct",
  kind: "query",
  audience: ["public"],
  summary: {
    en: "Full product: variants, facts with provenance and evidence, the zero-profit price breakdown, the supplier's attestation, and schema.org JSON-LD.",
    zh: "商品全部信息：规格、带来源和证据的事实、零利润价格拆分、商家确认记录，以及 schema.org JSON-LD。",
  },
  input: z.object({ productId: id, lang }),
  output: z.object({
    productId: id,
    title: z.string(),
    description: z.string(),
    category: z.string(),
    supplier: z.object({ supplierId: id, name: z.string(), location: z.string() }),
    attestation: z.unknown(),
    media: z.array(z.record(z.string(), z.unknown())),
    skus: z.array(
      z.object({
        skuId: id,
        attributes: z.record(z.string(), z.string()),
        facts: z.array(z.record(z.string(), z.unknown())),
        evidence: z.array(z.record(z.string(), z.unknown())),
        mediaIds: z.array(z.string()).describe("Photos of this variant (media.mediaId)"),
        moq: z.number().int().nullable(),
        leadTimeDays: z.number().int().nullable(),
        price: z.record(z.string(), z.unknown()).nullable(),
      }),
    ),
    jsonLd: z.record(z.string(), z.unknown()),
  }),
  handler: (input, ctx) => getCatalogProduct(ctx.db(), input.productId, { mediaBaseUrl: ctx.services.mediaBaseUrl, lang: input.lang }),
});

export const MARKETPLACE_OPERATIONS = [
  supplierInvite,
  supplierJoin,
  supplierUpdateProfile,
  supplierAddDocument,
  supplierAttestationPreview,
  supplierAttest,
  supplierReview,
  productDraft,
  productRevise,
  productAddSource,
  productAddMedia,
  productRemoveMedia,
  productDeclareSku,
  productRemoveSku,
  productRecordCost,
  productAttachEvidence,
  productAttestationPreview,
  productAttest,
  productReview,
  productDelist,
  productRelist,
  productListMine,
  catalogSearch,
  catalogSuggest,
  catalogRelated,
  catalogGetProduct,
] as const;

// ---------- 商家自己的资料、运费设置、商品详情（供应商端界面用） ----------

function ownSupplier(ctx: OpContext, supplierId: string) {
  const a = actorOf(ctx);
  const ok = a.kind === "admin" || (a.kind === "supplier" && a.id === supplierId) || (a.kind === "agent" && a.onBehalfOf === `supplier:${supplierId}`);
  if (!ok) throw new ApiError(403, "FORBIDDEN", "not acting for this supplier");
}
const j = <T>(v: unknown) => (typeof v === "string" ? JSON.parse(v) : v) as T;

export const supplierGet = defineOperation({
  id: "supplier.get",
  kind: "query",
  audience: ["supplier", "agent", "admin"],
  scope: ["catalog.write", "orders.fulfil"],
  summary: { en: "The supplier's own profile, review status and shipping settings.", zh: "商家自己的资料、审核状态和运费设置。" },
  input: z.object({ supplierId: id }),
  output: z.object({
    supplierId: id,
    status: z.string(),
    companyName: z.string().nullable(),
    companyNameEn: z.string().nullable(),
    province: z.string().nullable(),
    city: z.string().nullable(),
    categories: z.array(z.string()),
    documents: z.array(z.record(z.string(), z.unknown())),
    provenance: z.record(z.string(), z.string()),
    attestation: z.unknown(),
    rejection: z.unknown(),
    shipping: z.array(z.object({ market: z.string(), rule: z.record(z.string(), z.unknown()) })),
  }),
  async handler(input, ctx) {
    ownSupplier(ctx, input.supplierId);
    const { rows } = await ctx.db().query<Record<string, unknown>>("SELECT * FROM suppliers_view WHERE id = $1", [input.supplierId]);
    const s = rows[0];
    if (!s) throw new ApiError(404, "NOT_FOUND", "supplier not found");
    const { rows: ship } = await ctx.db().query<{ market: string; rule: unknown }>("SELECT market, rule FROM shipping_view WHERE supplier_id = $1 ORDER BY market", [input.supplierId]);
    return {
      supplierId: input.supplierId,
      status: String(s.status),
      companyName: (s.company_name as string) ?? null,
      companyNameEn: (s.company_name_en as string) ?? null,
      province: (s.province as string) ?? null,
      city: (s.city as string) ?? null,
      categories: j<string[]>(s.categories),
      documents: j<Record<string, unknown>[]>(s.documents),
      provenance: j<Record<string, string>>(s.provenance),
      attestation: j(s.attestation),
      rejection: j(s.rejection),
      shipping: ship.map((r) => ({ market: r.market, rule: j<Record<string, unknown>>(r.rule) })),
    };
  },
});

export const productGet = defineOperation({
  id: "product.get",
  kind: "query",
  audience: ["supplier", "agent", "admin"],
  scope: "catalog.write",
  summary: { en: "A product as its supplier sees it, including drafts, with every fact's provenance.", zh: "商家视角的商品（含草稿），每条信息带来源等级。" },
  input: z.object({ productId: id }),
  output: z.object({ product: z.record(z.string(), z.unknown()), skus: z.array(z.record(z.string(), z.unknown())) }),
  async handler(input, ctx) {
    const { rows } = await ctx.db().query<Record<string, unknown>>("SELECT * FROM products_view WHERE id = $1", [input.productId]);
    const p = rows[0];
    if (!p) throw new ApiError(404, "NOT_FOUND", "product not found");
    ownSupplier(ctx, String(p.supplier_id));
    const { rows: skus } = await ctx.db().query<Record<string, unknown>>("SELECT * FROM skus_view WHERE product_id = $1 ORDER BY id", [input.productId]);
    const clean = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "string" && /^[[{]/.test(v) ? j(v) : v]));
    return { product: clean(p), skus: skus.map(clean) };
  },
});

export const SUPPLIER_VIEW_OPERATIONS = [supplierGet, productGet] as const;
