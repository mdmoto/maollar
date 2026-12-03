import type { Actor, Db, StoredEvent } from "@maollar/core";
import { z } from "zod";
import {
  actsForSupplier,
  bytes,
  contentHash,
  defaultProvenance,
  DomainError,
  eventInput,
  id,
  loadStream,
  mime,
  newId,
  provenanceLevel,
  reasonCode,
  requireAdmin,
  requireHumanSupplier,
  requireSupplier,
  sha256,
  type CommandOptions,
} from "./common.js";
import type { DomainKernel } from "./kernel.js";

/**
 * 供应商入驻（AI 友好）：商家拍营业执照、说一句话，AI 识别并填写资料（ai_inferred），
 * 商家核对后确认属实（SupplierAttested，绑定内容哈希），平台审核。
 */

export const SUPPLIER_STREAM = "supplier";

const docType = z.enum(["business_license", "export_license", "brand_authorization", "quality_certificate", "factory_photo", "other"]);
const profileFields = ["companyName", "companyNameEn", "province", "city", "categories", "description"] as const;

export const supplierEvents = {
  SupplierInvited: z.object({ supplierId: id, invitedBy: id }).strict(),
  SupplierJoined: z.object({ supplierId: id }).strict(),
  SupplierProfileUpdated: z
    .object({
      supplierId: id,
      companyName: z.string().min(1).max(200),
      companyNameEn: z.string().min(1).max(200).optional(),
      province: z.string().min(1).max(50),
      city: z.string().min(1).max(50),
      categories: z.array(z.string().regex(/^[a-z0-9]+(\.[a-z0-9-]+)*$/)).max(20),
      description: z.string().max(4000).optional(),
      provenance: z.partialRecord(z.enum(profileFields), provenanceLevel),
    })
    .strict(),
  SupplierDocumentAdded: z
    .object({ supplierId: id, documentId: id, docType, sha256, mime, bytes })
    .strict(),
  SupplierAttested: z.object({ supplierId: id, contentHash: sha256, statement: z.literal("supplier-profile/v1") }).strict(),
  SupplierApproved: z.object({ supplierId: id }).strict(),
  SupplierRejected: z.object({ supplierId: id, reasonCode, note: z.string().max(1000).optional() }).strict(),
};

export type SupplierStatus = "none" | "invited" | "joined" | "submitted" | "approved" | "rejected";

export type SupplierState = {
  version: number;
  status: SupplierStatus;
  profile: Record<string, unknown> | null;
  documents: { documentId: string; docType: string; sha256: string }[];
  approvedOnce: boolean;
};

export function evolveSupplier(events: readonly StoredEvent[]): SupplierState {
  const s: SupplierState = { version: 0, status: "none", profile: null, documents: [], approvedOnce: false };
  for (const e of events) {
    s.version = e.streamVersion;
    const p = e.public as Record<string, unknown>;
    switch (e.type) {
      case "SupplierInvited":
        s.status = "invited";
        break;
      case "SupplierJoined":
        s.status = "joined";
        break;
      case "SupplierProfileUpdated": {
        const { supplierId: _, provenance: __, ...profile } = p;
        s.profile = profile;
        if (s.status === "submitted") s.status = "joined";
        break;
      }
      case "SupplierDocumentAdded":
        s.documents.push({ documentId: String(p.documentId), docType: String(p.docType), sha256: String(p.sha256) });
        if (s.status === "submitted") s.status = "joined";
        break;
      case "SupplierAttested":
        s.status = "submitted";
        break;
      case "SupplierApproved":
        s.status = "approved";
        s.approvedOnce = true;
        break;
      case "SupplierRejected":
        s.status = "rejected";
        break;
    }
  }
  return s;
}

/** 商家确认的内容：公开资料 + 证件哈希。确认时必须与这里算出的哈希一致 */
export function supplierAttestationContent(s: SupplierState) {
  return {
    statement: "supplier-profile/v1",
    profile: s.profile,
    documents: s.documents.map((d) => ({ docType: d.docType, sha256: d.sha256 })).sort((a, b) => a.sha256.localeCompare(b.sha256)),
  } as const;
}

export async function getSupplier(db: Db, supplierId: string) {
  const state = evolveSupplier(await loadStream(db, SUPPLIER_STREAM, supplierId));
  if (state.status === "none") throw new DomainError("NOT_FOUND", `supplier ${supplierId} not found`);
  return state;
}

const EDITABLE: SupplierStatus[] = ["joined", "submitted", "rejected", "approved"];

export function supplierCommands(kernel: DomainKernel) {
  const commit = (db: Db, input: Parameters<DomainKernel["commit"]>[1]) => kernel.commit(db, input);

  return {
    /** 合作伙伴或平台邀请供应商；邮箱只存私密部分 */
    async invite(db: Db, actor: Actor, input: { email: string; supplierId?: string | undefined }, opts: CommandOptions = {}) {
      if (actor.kind !== "admin" && actor.kind !== "partner") throw new DomainError("FORBIDDEN", "only partners and admins invite suppliers");
      const supplierId = input.supplierId ?? newId("sup");
      const s = evolveSupplier(await loadStream(db, SUPPLIER_STREAM, supplierId));
      if (s.status !== "none") throw new DomainError("ALREADY_EXISTS", `supplier ${supplierId} exists`);
      const r = await commit(
        db,
        eventInput(actor, SUPPLIER_STREAM, supplierId, 0, "SupplierInvited", { supplierId, invitedBy: actor.id }, {
          ...opts,
          private: { email: z.string().email().max(200).parse(input.email).toLowerCase() },
        }),
      );
      return { supplierId, seq: r.event.seq };
    },

    async join(db: Db, actor: Actor, input: { supplierId: string }, opts: CommandOptions = {}) {
      requireHumanSupplier(actor, input.supplierId);
      const s = await getSupplier(db, input.supplierId);
      if (s.status !== "invited") throw new DomainError("INVALID_STATE", `supplier is ${s.status}`);
      const r = await commit(db, eventInput(actor, SUPPLIER_STREAM, input.supplierId, s.version, "SupplierJoined", { supplierId: input.supplierId }, opts));
      return { seq: r.event.seq };
    },

    /**
     * 写入资料。通常由 AI 根据营业执照和商家的描述填写；商家本人也可以直接改。
     * 已通过审核的商家不能改公司名称和所在地（需要重新审核的字段）。
     */
    async updateProfile(
      db: Db,
      actor: Actor,
      input: {
        supplierId: string;
        companyName: string;
        companyNameEn?: string | undefined;
        province: string;
        city: string;
        categories: string[];
        description?: string | undefined;
        contact?: { name?: string | undefined; phone?: string | undefined; email?: string | undefined; address?: string | undefined } | undefined;
      },
      opts: CommandOptions = {},
    ) {
      requireSupplier(actor, input.supplierId);
      const s = await getSupplier(db, input.supplierId);
      if (!EDITABLE.includes(s.status)) throw new DomainError("INVALID_STATE", `supplier is ${s.status}`);
      if (s.status === "approved" && s.profile) {
        for (const k of ["companyName", "province", "city"] as const) {
          if (s.profile[k] !== input[k]) throw new DomainError("FIELD_LOCKED", `${k} cannot change after approval; contact the platform`);
        }
      }
      const level = defaultProvenance(actor);
      const { contact, ...pub } = input;
      const provenance = Object.fromEntries(profileFields.filter((k) => pub[k] !== undefined).map((k) => [k, level]));
      const r = await commit(
        db,
        eventInput(actor, SUPPLIER_STREAM, input.supplierId, s.version, "SupplierProfileUpdated", { ...pub, provenance }, {
          ...opts,
          private: contact ? { contact } : undefined,
        }),
      );
      return { seq: r.event.seq };
    },

    /** 证件、工厂照片等：文件进私有存储，日志只记哈希 */
    async addDocument(
      db: Db,
      actor: Actor,
      input: { supplierId: string; docType: z.infer<typeof docType>; sha256: string; mime: string; bytes: number; storageKey: string },
      opts: CommandOptions = {},
    ) {
      requireSupplier(actor, input.supplierId);
      const s = await getSupplier(db, input.supplierId);
      if (!EDITABLE.includes(s.status)) throw new DomainError("INVALID_STATE", `supplier is ${s.status}`);
      const documentId = newId("doc");
      const { storageKey, ...pub } = input;
      const r = await commit(
        db,
        eventInput(actor, SUPPLIER_STREAM, input.supplierId, s.version, "SupplierDocumentAdded", { ...pub, documentId }, {
          ...opts,
          private: { storageKey },
        }),
      );
      return { documentId, seq: r.event.seq };
    },

    /** 给商家看的确认摘要和内容哈希 */
    async attestationPreview(db: Db, actor: Actor, supplierId: string) {
      if (!actsForSupplier(actor, supplierId) && actor.kind !== "admin") throw new DomainError("FORBIDDEN", "not allowed");
      const s = await getSupplier(db, supplierId);
      const content = supplierAttestationContent(s);
      return { content, contentHash: await contentHash(content as never), missing: missingForSupplier(s) };
    },

    /** 商家本人确认属实，提交审核 */
    async attest(db: Db, actor: Actor, input: { supplierId: string; contentHash: string }, opts: CommandOptions = {}) {
      requireHumanSupplier(actor, input.supplierId);
      const s = await getSupplier(db, input.supplierId);
      if (!["joined", "rejected"].includes(s.status)) throw new DomainError("INVALID_STATE", `supplier is ${s.status}`);
      const missing = missingForSupplier(s);
      if (missing.length) throw new DomainError("INCOMPLETE", "profile is incomplete", { missing });
      const expected = await contentHash(supplierAttestationContent(s) as never);
      if (expected !== input.contentHash) {
        throw new DomainError("CONTENT_CHANGED", "content changed since the preview; review again", { contentHash: expected });
      }
      const r = await commit(
        db,
        eventInput(actor, SUPPLIER_STREAM, input.supplierId, s.version, "SupplierAttested", {
          supplierId: input.supplierId,
          contentHash: expected,
          statement: "supplier-profile/v1",
        }, opts),
      );
      return { seq: r.event.seq };
    },

    async review(
      db: Db,
      actor: Actor,
      input: { supplierId: string; decision: "approve" | "reject"; reasonCode?: string | undefined; note?: string | undefined },
      opts: CommandOptions = {},
    ) {
      requireAdmin(actor);
      const s = await getSupplier(db, input.supplierId);
      if (s.status !== "submitted") throw new DomainError("INVALID_STATE", `supplier is ${s.status}`);
      const r =
        input.decision === "approve"
          ? await commit(db, eventInput(actor, SUPPLIER_STREAM, input.supplierId, s.version, "SupplierApproved", { supplierId: input.supplierId }, opts))
          : await commit(
              db,
              eventInput(actor, SUPPLIER_STREAM, input.supplierId, s.version, "SupplierRejected", {
                supplierId: input.supplierId,
                reasonCode: input.reasonCode ?? "OTHER",
                note: input.note,
              }, opts),
            );
      return { seq: r.event.seq };
    },
  };
}

function missingForSupplier(s: SupplierState) {
  const missing: string[] = [];
  if (!s.profile) missing.push("profile");
  if (!s.documents.some((d) => d.docType === "business_license")) missing.push("business_license");
  return missing;
}
