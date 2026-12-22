import type { Projector, Sql, StoredEvent } from "@maollar/core";
import { buyerProjectors } from "./buyer.js";
import { orderProjectors } from "./orders.js";
import { shippingProjectors } from "./shipping.js";
import { identityProjectors } from "./mandate.js";
import { EXCHANGE_VIEWS, exchangeProjectors } from "./exchange.js";
import { ANCHOR_VIEWS, anchorProjectors } from "./anchor.js";

/**
 * 视图投影：只根据事件内容更新视图表，可以清空后从头重放得到同样结果（有测试覆盖）。
 */
export const VIEWS = ["suppliers_view", "supplier_contacts", "products_view", "skus_view", "accounts", "mandates_view", "identities", "shipping_view", "orders_view", "order_suppliers", "order_contacts", ...EXCHANGE_VIEWS, ...ANCHOR_VIEWS] as const;

const j = (v: unknown) => JSON.stringify(v ?? null);
const parse = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

async function one(tx: Sql, sql: string, params: unknown[]) {
  const { rows } = await tx.query<Record<string, unknown>>(sql, params);
  return rows[0];
}

/** 更新视图行，同时记录版本和事件序号 */
async function touch(tx: Sql, table: string, id: string, e: StoredEvent, set: string, params: unknown[] = []) {
  const sets = ["version = $2", "updated_seq = $3", set].filter(Boolean).join(", ");
  await tx.query(`UPDATE ${table} SET ${sets} WHERE id = $1`, [id, e.streamVersion, e.seq, ...params]);
}

const upgradeProvenance = (level: string) => (level === "ai_inferred" ? "supplier_declared" : level);

// ---------- 供应商 ----------

const supplierProjectors: Record<string, Projector> = {
  async SupplierInvited(tx, e) {
    await tx.query(
      "INSERT INTO suppliers_view (id, status, invited_by, version, updated_seq) VALUES ($1, 'invited', $2, $3, $4)",
      [e.public.supplierId, e.public.invitedBy, e.streamVersion, e.seq],
    );
  },
  async SupplierJoined(tx, e) {
    await touch(tx, "suppliers_view", String(e.public.supplierId), e, "status = 'joined'");
  },
  async SupplierProfileUpdated(tx, e, priv) {
    const p = e.public as Record<string, unknown>;
    await touch(
      tx,
      "suppliers_view",
      String(p.supplierId),
      e,
      `company_name = $4, company_name_en = $5, province = $6, city = $7, categories = $8::jsonb, description = $9,
       provenance = $10::jsonb, status = CASE WHEN status = 'submitted' THEN 'joined' ELSE status END`,
      [p.companyName, p.companyNameEn ?? null, p.province, p.city, j(p.categories), p.description ?? null, j(p.provenance)],
    );
    if (priv?.contact) {
      await tx.query(
        `INSERT INTO supplier_contacts (supplier_id, contact, updated_seq) VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (supplier_id) DO UPDATE SET contact = EXCLUDED.contact, updated_seq = EXCLUDED.updated_seq`,
        [p.supplierId, j(priv.contact), e.seq],
      );
    }
  },
  async SupplierDocumentAdded(tx, e) {
    const { supplierId, ...doc } = e.public as Record<string, unknown>;
    await touch(
      tx,
      "suppliers_view",
      String(supplierId),
      e,
      "documents = documents || jsonb_build_array($4::jsonb), status = CASE WHEN status = 'submitted' THEN 'joined' ELSE status END",
      [j(doc)],
    );
  },
  async SupplierAttested(tx, e) {
    const id = String(e.public.supplierId);
    const row = await one(tx, "SELECT provenance FROM suppliers_view WHERE id = $1", [id]);
    const provenance = Object.fromEntries(Object.entries(parse(row?.provenance) ?? {}).map(([k, v]) => [k, upgradeProvenance(String(v))]));
    await touch(tx, "suppliers_view", id, e, "status = 'submitted', attestation = $4::jsonb, provenance = $5::jsonb", [
      j({ contentHash: e.public.contentHash, seq: e.seq, at: e.occurredAt }),
      j(provenance),
    ]);
  },
  async SupplierApproved(tx, e) {
    await touch(tx, "suppliers_view", String(e.public.supplierId), e, "status = 'approved', approved_at = $4, rejection = NULL", [e.occurredAt]);
  },
  async SupplierRejected(tx, e) {
    const { supplierId, ...rejection } = e.public as Record<string, unknown>;
    await touch(tx, "suppliers_view", String(supplierId), e, "status = 'rejected', rejection = $4::jsonb", [j(rejection)]);
  },
};

// ---------- 商品 ----------

/** 确认或上架后的任何编辑都让商品退回草稿（与 evolveProduct 一致） */
const backToDraft = "status = 'draft'";

const productProjectors: Record<string, Projector> = {
  async ProductDrafted(tx, e) {
    const p = e.public as Record<string, unknown>;
    await tx.query(
      `INSERT INTO products_view (id, supplier_id, status, title, category, description, version, updated_seq)
       VALUES ($1, $2, 'draft', $3::jsonb, $4, $5::jsonb, $6, $7)`,
      [p.productId, p.supplierId, j(p.title), p.category, j(p.description), e.streamVersion, e.seq],
    );
  },
  async ProductDetailsRevised(tx, e) {
    const p = e.public as Record<string, unknown>;
    await touch(tx, "products_view", String(p.productId), e, `${backToDraft}, title = $4::jsonb, category = $5, description = $6::jsonb`, [
      j(p.title),
      p.category,
      j(p.description),
    ]);
  },
  async ProductSourceAdded(tx, e) {
    const { productId, ...src } = e.public as Record<string, unknown>;
    await touch(tx, "products_view", String(productId), e, `${backToDraft}, sources = sources || jsonb_build_array($4::jsonb)`, [j(src)]);
  },
  async ProductMediaAdded(tx, e) {
    const { productId, ...media } = e.public as Record<string, unknown>;
    await touch(tx, "products_view", String(productId), e, `${backToDraft}, media = media || jsonb_build_array($4::jsonb)`, [j(media)]);
  },
  async ProductMediaRemoved(tx, e) {
    const id = String(e.public.productId);
    const row = await one(tx, "SELECT media FROM products_view WHERE id = $1", [id]);
    const media = (parse(row?.media) as { mediaId: string }[]).filter((m) => m.mediaId !== e.public.mediaId);
    await touch(tx, "products_view", id, e, `${backToDraft}, media = $4::jsonb`, [j(media)]);
  },
  async SkuDeclared(tx, e) {
    const p = e.public as Record<string, unknown>;
    const product = await one(tx, "SELECT supplier_id FROM products_view WHERE id = $1", [p.productId]);
    await tx.query(
      `INSERT INTO skus_view (id, product_id, supplier_id, attributes, facts, media_ids, updated_seq)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7)
       ON CONFLICT (id) DO UPDATE SET attributes = EXCLUDED.attributes, facts = EXCLUDED.facts, media_ids = EXCLUDED.media_ids, updated_seq = EXCLUDED.updated_seq`,
      [p.skuId, p.productId, product?.supplier_id, j(p.attributes), j(p.facts), j(p.mediaIds ?? []), e.seq],
    );
    await touch(tx, "products_view", String(p.productId), e, backToDraft);
  },
  async SkuRemoved(tx, e) {
    await tx.query("DELETE FROM skus_view WHERE id = $1", [e.public.skuId]);
    await touch(tx, "products_view", String(e.public.productId), e, backToDraft);
  },
  async SkuCostRecorded(tx, e) {
    const { productId, skuId, ...cost } = e.public as Record<string, unknown>;
    await tx.query("UPDATE skus_view SET cost = $2::jsonb, updated_seq = $3 WHERE id = $1", [skuId, j(cost), e.seq]);
    await touch(tx, "products_view", String(productId), e, backToDraft);
  },
  async SkuEvidenceAttached(tx, e) {
    const { productId, skuId, ...evidence } = e.public as Record<string, unknown>;
    await tx.query("UPDATE skus_view SET evidence = evidence || jsonb_build_array($2::jsonb), updated_seq = $3 WHERE id = $1", [
      skuId,
      j(evidence),
      e.seq,
    ]);
    await touch(tx, "products_view", String(productId), e, backToDraft);
  },
  async ProductAttested(tx, e) {
    const id = String(e.public.productId);
    // 商家确认后，AI 推断的内容升级为商家声明
    const { rows } = await tx.query<{ id: string; facts: unknown }>("SELECT id, facts FROM skus_view WHERE product_id = $1", [id]);
    for (const r of rows) {
      const facts = (parse(r.facts) as { provenance: string }[]).map((f) => ({ ...f, provenance: upgradeProvenance(f.provenance) }));
      await tx.query("UPDATE skus_view SET facts = $2::jsonb, updated_seq = $3 WHERE id = $1", [r.id, j(facts), e.seq]);
    }
    const row = await one(tx, "SELECT media FROM products_view WHERE id = $1", [id]);
    const media = (parse(row?.media) as { provenance: string }[]).map((m) => ({ ...m, provenance: upgradeProvenance(m.provenance) }));
    await touch(tx, "products_view", id, e, "status = 'attested', attestation = $4::jsonb, media = $5::jsonb", [
      j({ contentHash: e.public.contentHash, seq: e.seq, at: e.occurredAt }),
      j(media),
    ]);
  },
  async ProductApproved(tx, e) {
    await touch(tx, "products_view", String(e.public.productId), e, "status = 'approved', approved_at = $4, rejection = NULL", [e.occurredAt]);
  },
  async ProductRejected(tx, e) {
    const { productId, ...rejection } = e.public as Record<string, unknown>;
    await touch(tx, "products_view", String(productId), e, "status = 'rejected', rejection = $4::jsonb", [j(rejection)]);
  },
  async ProductDelisted(tx, e) {
    await touch(tx, "products_view", String(e.public.productId), e, "status = 'delisted'");
  },
  async ProductRelisted(tx, e) {
    await touch(tx, "products_view", String(e.public.productId), e, "status = 'approved'");
  },
  async PriceVersionPublished(tx, e) {
    const { productId, skuId, ...price } = e.public as Record<string, unknown>;
    await tx.query("UPDATE skus_view SET price = $2::jsonb, price_version = $3, updated_seq = $4 WHERE id = $1", [
      skuId,
      j(price),
      price.version,
      e.seq,
    ]);
    await touch(tx, "products_view", String(productId), e, "");
  },
};

export const PROJECTORS: Record<string, Projector[]> = {};
for (const group of [supplierProjectors, productProjectors, identityProjectors, buyerProjectors, shippingProjectors, orderProjectors, exchangeProjectors, anchorProjectors]) {
  for (const [type, fn] of Object.entries(group)) (PROJECTORS[type] ??= []).push(fn);
}
