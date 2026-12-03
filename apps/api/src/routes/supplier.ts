import { Hono } from "hono";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import Papa from "papaparse";
import { evidenceFiles, products, skus, supplierDocuments, suppliers } from "@maollar/db";
import { type AppEnv, audit, requireAccount, requireSupplier } from "../lib/context.js";
import { HttpError, readJson } from "../lib/http.js";
import { idempotent } from "../lib/idempotency.js";
import { storeUpload } from "../lib/uploads.js";
import { createProduct, currencySchema, FACT_KEY, productDetail, productInput, type ProductInput, updateSku } from "../services/catalog.js";

export const supplierRoutes = new Hono<AppEnv>();
supplierRoutes.use("*", requireSupplier);

const DOCUMENT_KINDS = ["business_license", "brand_authorization", "certificate", "other"] as const;
const PRODUCT_FILE_KINDS = ["photo", "spec_sheet", "test_report", "certificate", "other"] as const;

supplierRoutes.get("/me", async (c) => {
  const supplier = c.get("supplier");
  const docs = await c
    .get("deps")
    .db.select({ id: supplierDocuments.id, kind: supplierDocuments.kind, sha256: supplierDocuments.sha256, createdAt: supplierDocuments.createdAt })
    .from(supplierDocuments)
    .where(eq(supplierDocuments.supplierId, supplier.id))
    .orderBy(desc(supplierDocuments.createdAt));
  return c.json({ supplier: publicSupplier(supplier), role: c.get("supplierRole"), documents: docs });
});

const profileSchema = z.object({
  legalName: z.string().trim().min(2).max(200),
  payoutCurrency: currencySchema.default("CNY"),
  profile: z.object({
    contactName: z.string().trim().min(1).max(100),
    contactPhone: z.string().trim().min(5).max(40),
    address: z.string().trim().min(5).max(500),
    businessLicenseNo: z.string().trim().min(5).max(50),
    shipFromCity: z.string().trim().min(1).max(100),
    mainCategories: z.array(z.string().trim().min(1).max(50)).max(20).default([]),
    website: z.string().trim().url().max(300).optional(),
  }),
});

supplierRoutes.put("/profile", async (c) => {
  const supplier = c.get("supplier");
  if (supplier.status === "pending_review") throw new HttpError(409, "under_review");
  if (supplier.status === "suspended") throw new HttpError(403, "supplier_suspended");
  const body = await readJson(c, profileSchema);
  const [updated] = await c
    .get("deps")
    .db.update(suppliers)
    .set({ legalName: body.legalName, payoutCurrency: body.payoutCurrency, profile: body.profile })
    .where(eq(suppliers.id, supplier.id))
    .returning();
  await audit(c, "supplier.profile_update", "supplier", supplier.id);
  return c.json({ supplier: publicSupplier(updated!) });
});

supplierRoutes.post("/documents", async (c) => {
  const supplier = c.get("supplier");
  const { upload, form } = await storeUpload(c, `suppliers/${supplier.id}/documents`);
  const kind = z.enum(DOCUMENT_KINDS).parse(form.kind);
  const [doc] = await c
    .get("deps")
    .db.insert(supplierDocuments)
    .values({ supplierId: supplier.id, kind, r2Key: upload.key, sha256: upload.sha256 })
    .returning();
  await audit(c, "supplier.document_upload", "supplier", supplier.id, { kind, sha256: upload.sha256 });
  return c.json({ document: { id: doc!.id, kind, sha256: upload.sha256 } }, 201);
});

/** 提交入驻审核：资料完整且至少上传了营业执照。 */
supplierRoutes.post("/submit", async (c) => {
  const supplier = c.get("supplier");
  if (!["invited", "rejected"].includes(supplier.status)) throw new HttpError(409, "cannot_submit_in_status", supplier.status);
  const parsed = profileSchema.safeParse({ legalName: supplier.legalName, payoutCurrency: supplier.payoutCurrency, profile: supplier.profile });
  if (!parsed.success) throw new HttpError(422, "profile_incomplete", undefined, parsed.error.flatten());
  const { db } = c.get("deps");
  const [license] = await db
    .select({ id: supplierDocuments.id })
    .from(supplierDocuments)
    .where(and(eq(supplierDocuments.supplierId, supplier.id), eq(supplierDocuments.kind, "business_license")))
    .limit(1);
  if (!license) throw new HttpError(422, "business_license_required");
  const [updated] = await db.update(suppliers).set({ status: "pending_review" }).where(eq(suppliers.id, supplier.id)).returning();
  await audit(c, "supplier.submit_review", "supplier", supplier.id);
  return c.json({ supplier: publicSupplier(updated!) });
});

// ---------- 商品 ----------

supplierRoutes.get("/products", async (c) => {
  const supplier = c.get("supplier");
  const rows = await c
    .get("deps")
    .db.select({
      id: products.id,
      status: products.status,
      title: products.title,
      reviewNote: products.reviewNote,
      createdAt: products.createdAt,
      skuCount: sql<number>`(select count(*)::int from ${skus} where ${skus.productId} = ${products.id})`,
    })
    .from(products)
    .where(eq(products.supplierId, supplier.id))
    .orderBy(desc(products.createdAt))
    .limit(500);
  return c.json({ products: rows });
});

supplierRoutes.post("/products", async (c) => {
  const supplier = c.get("supplier");
  const account = requireAccount(c);
  const body = await readJson(c, productInput);
  return idempotent(c, "POST /supplier/products", async () => {
    const product = await createProduct(c.get("deps").db, supplier.id, account.id, body);
    await audit(c, "product.create", "product", product.id);
    return { status: 201, body: { product: await productDetail(c.get("deps").db, product.id, { includeCost: true }) } };
  });
});

async function ownProduct(c: Parameters<typeof requireAccount>[0], productId: string) {
  const parsed = z.string().uuid().safeParse(productId);
  if (!parsed.success) throw new HttpError(404, "product_not_found");
  const [product] = await c
    .get("deps")
    .db.select()
    .from(products)
    .where(and(eq(products.id, productId), eq(products.supplierId, c.get("supplier").id)))
    .limit(1);
  if (!product) throw new HttpError(404, "product_not_found");
  return product;
}

supplierRoutes.get("/products/:id", async (c) => {
  const product = await ownProduct(c, c.req.param("id"));
  return c.json({ product: await productDetail(c.get("deps").db, product.id, { includeCost: true }) });
});

supplierRoutes.post("/products/:id/files", async (c) => {
  const supplier = c.get("supplier");
  const product = await ownProduct(c, c.req.param("id"));
  const { upload, form } = await storeUpload(c, `suppliers/${supplier.id}/products/${product.id}`);
  const kind = z.enum(PRODUCT_FILE_KINDS).parse(form.kind ?? "photo");
  const [file] = await c
    .get("deps")
    .db.insert(evidenceFiles)
    .values({ supplierId: supplier.id, productId: product.id, kind, contentType: upload.contentType, r2Key: upload.key, sha256: upload.sha256 })
    .returning();
  return c.json({ file: { id: file!.id, kind, sha256: upload.sha256 } }, 201);
});

supplierRoutes.post("/skus/:skuId", async (c) => {
  const supplier = c.get("supplier");
  const account = requireAccount(c);
  const skuId = z.string().uuid().parse(c.req.param("skuId"));
  const { db } = c.get("deps");
  const [row] = await db
    .select({ productId: products.id, status: products.status })
    .from(skus)
    .innerJoin(products, eq(products.id, skus.productId))
    .where(and(eq(skus.id, skuId), eq(products.supplierId, supplier.id)))
    .limit(1);
  if (!row) throw new HttpError(404, "sku_not_found");
  if (row.status === "in_review") throw new HttpError(409, "under_review");
  const body = await readJson(
    c,
    z.object({
      facts: z.record(z.string().regex(FACT_KEY), z.union([z.string().min(1).max(2000), z.number().finite(), z.boolean()])).optional(),
      unitCost: z.string().regex(/^\d{1,12}(\.\d{1,4})?$/).optional(),
      currency: currencySchema.optional(),
    }),
  );
  await updateSku(db, skuId, account.id, body);
  // 已上架商品修改后需要重新审核，价格在审核通过时重新生成。
  if (row.status === "listed") await db.update(products).set({ status: "draft" }).where(eq(products.id, row.productId));
  await audit(c, "sku.update", "sku", skuId, { fields: Object.keys(body) });
  return c.json({ product: await productDetail(db, row.productId, { includeCost: true }) });
});

supplierRoutes.post("/products/:id/submit", async (c) => {
  const supplier = c.get("supplier");
  if (supplier.status !== "approved") throw new HttpError(409, "supplier_not_approved");
  const product = await ownProduct(c, c.req.param("id"));
  if (!["draft", "rejected"].includes(product.status)) throw new HttpError(409, "cannot_submit_in_status", product.status);
  await c.get("deps").db.update(products).set({ status: "in_review", reviewNote: null }).where(eq(products.id, product.id));
  await audit(c, "product.submit_review", "product", product.id);
  return c.json({ product: { id: product.id, status: "in_review" } });
});

// ---------- 表格导入 ----------

export const IMPORT_COLUMNS = ["product_key", "title_zh", "title_en", "category", "sku", "unit_cost", "currency"] as const;

supplierRoutes.get("/products-import/template", (c) => {
  const header = [...IMPORT_COLUMNS, "attr:material", "attr:weight_g", "attr:color"].join(",");
  const sample = [
    "P001,不锈钢保温杯,Stainless steel vacuum mug,,P001-BLK-500,32.50,CNY,304 stainless steel,380,black",
    "P001,不锈钢保温杯,Stainless steel vacuum mug,,P001-WHT-500,32.50,CNY,304 stainless steel,380,white",
  ];
  c.header("content-type", "text/csv; charset=utf-8");
  c.header("content-disposition", 'attachment; filename="maollar-products-template.csv"');
  return c.body(`﻿${header}\n${sample.join("\n")}\n`);
});

/**
 * CSV 批量导入：每行一个 SKU，product_key 相同的行合并为一个商品；attr:xxx 列是商品事实。
 * 校验全部通过才写入；有任何一行出错就整体不写入，并返回逐行错误。
 */
supplierRoutes.post("/products-import", async (c) => {
  const supplier = c.get("supplier");
  const account = requireAccount(c);
  const form = await c.req.parseBody();
  const file = form.file;
  if (!(file instanceof File)) throw new HttpError(400, "file_required");
  if (file.size > 5 * 1024 * 1024) throw new HttpError(413, "file_too_large");
  const text = (await file.text()).replace(/^﻿/, "");
  const parsed = Papa.parse<Record<string, string>>(text, { header: true, skipEmptyLines: "greedy", transformHeader: (h) => h.trim() });
  if (parsed.errors.length) throw new HttpError(422, "csv_parse_error", undefined, parsed.errors.slice(0, 20));
  const missing = IMPORT_COLUMNS.filter((col) => !parsed.meta.fields?.includes(col) && col !== "title_en" && col !== "title_zh" && col !== "category");
  if (missing.length) throw new HttpError(422, "csv_missing_columns", missing.join(","));
  if (parsed.data.length > 2000) throw new HttpError(413, "too_many_rows");

  const groups = new Map<string, { input: ProductInput; rows: number[] }>();
  const errors: { row: number; message: string }[] = [];
  parsed.data.forEach((raw, i) => {
    const rowNo = i + 2; // 表头是第 1 行
    const key = raw.product_key?.trim();
    if (!key) return errors.push({ row: rowNo, message: "product_key is required" });
    const facts: Record<string, string> = {};
    for (const [col, value] of Object.entries(raw)) {
      if (!col.startsWith("attr:") || !value?.trim()) continue;
      const attr = col.slice(5).trim().toLowerCase();
      if (!FACT_KEY.test(attr)) return errors.push({ row: rowNo, message: `invalid attribute name: ${attr}` });
      facts[attr] = value.trim();
    }
    const group = groups.get(key) ?? {
      input: {
        categorySlug: raw.category?.trim() || undefined,
        title: { zh: raw.title_zh?.trim() || undefined, en: raw.title_en?.trim() || undefined },
        description: {},
        skus: [],
      } as ProductInput,
      rows: [],
    };
    group.input.skus.push({ supplierSku: raw.sku?.trim() ?? "", unitCost: raw.unit_cost?.trim() ?? "", currency: (raw.currency?.trim() || "CNY") as "CNY", facts });
    group.rows.push(rowNo);
    groups.set(key, group);
  });

  const valid: ProductInput[] = [];
  for (const [key, group] of groups) {
    const result = productInput.safeParse(group.input);
    if (!result.success) {
      const issues = result.error.issues.map((iss) => `${iss.path.join(".")}: ${iss.message}`).join("; ");
      errors.push({ row: group.rows[0]!, message: `product ${key}: ${issues}` });
    } else valid.push(result.data);
  }
  if (errors.length) return c.json({ imported: 0, errors: errors.sort((a, b) => a.row - b.row) }, 422);

  return idempotent(c, "POST /supplier/products-import", async () => {
    const { db } = c.get("deps");
    const created: string[] = [];
    for (const input of valid) {
      const product = await createProduct(db, supplier.id, account.id, input);
      created.push(product.id);
    }
    await audit(c, "product.import", "supplier", supplier.id, { products: created.length, rows: parsed.data.length });
    return { status: 201, body: { imported: created.length, productIds: created, errors: [] } };
  });
});

export function publicSupplier(s: typeof suppliers.$inferSelect) {
  return {
    id: s.id,
    legalName: s.legalName,
    country: s.country,
    status: s.status,
    payoutCurrency: s.payoutCurrency,
    profile: s.profile,
    reviewNote: s.reviewNote,
    reviewedAt: s.reviewedAt,
    createdAt: s.createdAt,
  };
}

export { inArray };
