import type { Actor, Db, Projector } from "@maollar/core";
import { formatAmount, parseAmount, sha256Hex } from "@maollar/shared";
import { z } from "zod";
import { DomainError, eventInput, id, loadStream, newId, type CommandOptions } from "./common.js";
import type { DomainKernel } from "./kernel.js";

/**
 * AI 授权凭证（借鉴 AP2 的意图授权）：委托人（商家或买家本人）把有限的权限授予一个 AI。
 * AI 有两种持有凭证的方式：
 * - 自己的 Ed25519 公钥：每次调用用私钥签名请求（RFC 9421）；
 * - OAuth 客户端：主流 AI 助手（MCP 授权规范）经买家在平台页面同意后拿到访问令牌。
 * 平台据此识别"哪个 AI、替谁、凭哪张凭证"，并把凭证编号写进它产生的每条事件。
 * 凭证本身公开记录在日志里，委托人可随时撤销，撤销后两种方式都立即失效。
 */

export const MANDATE_STREAM = "mandate";
export const PARTNER_STREAM = "partner";

/** 各类委托人可以授予的权限 */
export const GRANTABLE_SCOPES: Record<string, readonly string[]> = {
  supplier: ["catalog.write", "orders.fulfil"],
  /** 买家的 AI 可以替买家下单；付款仍由买家本人在付款页完成 */
  buyer: ["orders.place", "wallet.pay"],
};

const base64url = z.string().regex(/^[A-Za-z0-9_-]+$/);
const usd2 = z.string().regex(/^\d+(\.\d{1,2})?$/);

/**
 * 买家给 AI 的额度（负责人 2026-12-03：AI 授权额度）：单笔订单上限、这张凭证累计上限（美元，含运费）。
 * 不设就是不限；取消的订单不计入。额度公开记录在凭证事件里。
 */
export const mandateLimits = z.object({ perOrderUsd: usd2.optional(), totalUsd: usd2.optional() }).strict();
export type MandateLimits = z.infer<typeof mandateLimits>;

export const mandateEvents = {
  MandateIssued: z
    .object({
      mandateId: id,
      principal: z.string().regex(/^(supplier|buyer):[A-Za-z0-9_-]{1,64}$/),
      agentId: id,
      agentName: z.string().min(1).max(100).regex(/^[^\p{C}]+$/u, "no control characters"),
      agentKey: base64url.length(43).optional(),
      /** OAuth 方式：注册时分配的客户端编号（公开信息） */
      oauthClientId: id.optional(),
      scopes: z.array(z.string().regex(/^[a-z]+\.[a-z]+$/)).min(1).max(10),
      expiresAt: z.string().datetime(),
      limits: mandateLimits.optional(),
    })
    .strict()
    .refine((m) => (m.agentKey === undefined) !== (m.oauthClientId === undefined), "exactly one of agentKey or oauthClientId"),
  MandateRevoked: z.object({ mandateId: id, reasonCode: z.string().regex(/^[A-Z_]{2,40}$/) }).strict(),
  PartnerRegistered: z.object({ partnerId: id, name: z.string().min(1).max(200) }).strict(),
};

export function decodeBase64url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/** AI 的稳定编号：公钥哈希的前 20 位 */
export async function agentIdFor(agentKey: string) {
  return `agt_${(await sha256Hex(decodeBase64url(agentKey))).slice(0, 20)}`;
}

function principalOf(actor: Actor) {
  if (actor.kind !== "supplier" && actor.kind !== "buyer") throw new DomainError("FORBIDDEN", "only suppliers and buyers issue mandates");
  return { kind: actor.kind, principal: `${actor.kind}:${actor.id}` };
}

export type MandateRecord = {
  mandateId: string;
  principal: string;
  agentId: string;
  agentName: string;
  /** 用公钥签名的 AI 才有 */
  agentKey: string | null;
  /** 通过 OAuth 授权的 AI 才有 */
  oauthClientId: string | null;
  scopes: string[];
  expiresAt: string;
  revokedAt: string | null;
  limits: MandateLimits | null;
};

export async function getMandate(db: Db, mandateId: string): Promise<MandateRecord | null> {
  const { rows } = await db.query<Record<string, unknown>>("SELECT * FROM mandates_view WHERE id = $1", [mandateId]);
  const r = rows[0];
  if (!r) return null;
  return {
    mandateId: String(r.id),
    principal: String(r.principal),
    agentId: String(r.agent_id),
    agentName: String(r.agent_name),
    agentKey: r.agent_key ? String(r.agent_key) : null,
    oauthClientId: r.oauth_client_id ? String(r.oauth_client_id) : null,
    scopes: (typeof r.scopes === "string" ? JSON.parse(r.scopes) : r.scopes) as string[],
    expiresAt: new Date(r.expires_at as string).toISOString(),
    revokedAt: r.revoked_at ? new Date(r.revoked_at as string).toISOString() : null,
    limits: (typeof r.limits === "string" ? JSON.parse(r.limits) : r.limits) ?? null,
  };
}

/** 这张凭证下单的累计金额（不含已取消的订单） */
export async function mandateSpentUsd(db: Db, mandateId: string): Promise<string> {
  const { rows } = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM((e.public->'totals'->>'totalUsd')::numeric), 0)::text AS total FROM events e
      WHERE e.type = 'OrderPlaced' AND e.actor->>'mandateId' = $1
        AND NOT EXISTS (SELECT 1 FROM events c WHERE c.type = 'OrderCancelled' AND c.stream_type = e.stream_type AND c.stream_id = e.stream_id)`,
    [mandateId],
  );
  return formatAmount(parseAmount(rows[0]?.total ?? "0"));
}

/** AI 下单前检查额度；人下单不受影响 */
export async function checkMandateLimits(db: Db, actor: Actor, totalUsd: string) {
  if (actor.kind !== "agent" || !actor.mandateId) return;
  const m = await getMandate(db, actor.mandateId);
  const l = m?.limits;
  if (!l) return;
  const total = parseAmount(totalUsd);
  if (l.perOrderUsd !== undefined && total > parseAmount(l.perOrderUsd)) {
    throw new DomainError("MANDATE_LIMIT", `this order is over the per-order limit of ${l.perOrderUsd} USD`, { limit: "perOrderUsd", value: l.perOrderUsd });
  }
  if (l.totalUsd !== undefined) {
    const spent = parseAmount(await mandateSpentUsd(db, actor.mandateId));
    if (spent + total > parseAmount(l.totalUsd)) {
      throw new DomainError("MANDATE_LIMIT", `this order would exceed the budget of ${l.totalUsd} USD (spent ${formatAmount(spent)})`, {
        limit: "totalUsd",
        value: l.totalUsd,
        spentUsd: formatAmount(spent),
      });
    }
  }
}

export function mandateCommands(kernel: DomainKernel) {
  return {
    /** 委托人本人签发（AI 不能给自己或别的 AI 签发凭证） */
    async issue(
      db: Db,
      actor: Actor,
      input: {
        agentName: string;
        agentKey?: string | undefined;
        oauthClientId?: string | undefined;
        scopes: string[];
        expiresInDays: number;
        limits?: MandateLimits | undefined;
      },
      opts: CommandOptions = {},
    ) {
      const { kind, principal } = principalOf(actor);
      const allowed = GRANTABLE_SCOPES[kind] ?? [];
      const bad = input.scopes.filter((s) => !allowed.includes(s));
      if (bad.length) throw new DomainError("FORBIDDEN", `scopes not grantable: ${bad.join(", ")}`, { allowed });
      if ((input.agentKey === undefined) === (input.oauthClientId === undefined)) throw new DomainError("INVALID_REFERENCE", "give either agentKey or oauthClientId");
      if (input.agentKey !== undefined && decodeBase64url(input.agentKey).length !== 32) {
        throw new DomainError("INVALID_REFERENCE", "agentKey must be a raw 32-byte Ed25519 public key, base64url");
      }
      if (!Number.isInteger(input.expiresInDays) || input.expiresInDays < 1 || input.expiresInDays > 365) {
        throw new DomainError("INVALID_REFERENCE", "expiresInDays must be 1–365");
      }
      const limits = input.limits ? mandateLimits.parse(Object.fromEntries(Object.entries(input.limits).filter(([, v]) => v !== undefined && v !== ""))) : undefined;
      if (limits && kind !== "buyer") throw new DomainError("INVALID_REFERENCE", "spending limits apply to buyer mandates only");
      const mandateId = newId("mdt");
      const agentId = input.agentKey !== undefined ? await agentIdFor(input.agentKey) : `agt_${(await sha256Hex(`oauth:${input.oauthClientId}`)).slice(0, 20)}`;
      const expiresAt = new Date(Date.now() + input.expiresInDays * 86400_000).toISOString();
      const r = await kernel.commit(
        db,
        eventInput(actor, MANDATE_STREAM, mandateId, 0, "MandateIssued", {
          mandateId,
          principal,
          agentId,
          agentName: input.agentName,
          ...(input.agentKey !== undefined ? { agentKey: input.agentKey } : { oauthClientId: input.oauthClientId }),
          scopes: [...new Set(input.scopes)].sort(),
          expiresAt,
          ...(limits && Object.keys(limits).length ? { limits } : {}),
        }, opts),
      );
      return { mandateId, agentId, expiresAt, seq: r.event.seq };
    },

    async revoke(db: Db, actor: Actor, input: { mandateId: string }, opts: CommandOptions = {}) {
      const { principal } = principalOf(actor);
      const m = await getMandate(db, input.mandateId);
      if (!m || m.principal !== principal) throw new DomainError("NOT_FOUND", "mandate not found");
      if (m.revokedAt) throw new DomainError("INVALID_STATE", "mandate already revoked");
      const events = await loadStream(db, MANDATE_STREAM, input.mandateId);
      const r = await kernel.commit(
        db,
        eventInput(actor, MANDATE_STREAM, input.mandateId, events.length, "MandateRevoked", { mandateId: input.mandateId, reasonCode: "REVOKED_BY_PRINCIPAL" }, opts),
      );
      return { seq: r.event.seq };
    },

    async list(db: Db, actor: Actor) {
      const { principal } = principalOf(actor);
      const { rows } = await db.query<{ id: string }>("SELECT id FROM mandates_view WHERE principal = $1 ORDER BY issued_seq DESC", [principal]);
      return Promise.all(rows.map((r) => getMandate(db, r.id) as Promise<MandateRecord>));
    },
  };
}

export function partnerCommands(kernel: DomainKernel) {
  return {
    async register(db: Db, actor: Actor, input: { name: string; email: string }, opts: CommandOptions = {}) {
      if (actor.kind !== "admin") throw new DomainError("FORBIDDEN", "admin only");
      const partnerId = newId("ptn");
      const r = await kernel.commit(
        db,
        eventInput(actor, PARTNER_STREAM, partnerId, 0, "PartnerRegistered", { partnerId, name: input.name }, {
          ...opts,
          private: { email: z.string().email().parse(input.email).toLowerCase() },
        }),
      );
      return { partnerId, seq: r.event.seq };
    },
  };
}

// ---------- 投影 ----------

const upsertAccount = async (tx: Parameters<Projector>[0], kind: string, principalId: string, email: unknown, seq: number) => {
  if (typeof email !== "string") return;
  await tx.query(
    `INSERT INTO accounts (id, email, kind, principal_id, updated_seq) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, updated_seq = EXCLUDED.updated_seq`,
    [`${kind}:${principalId}`, email.toLowerCase(), kind, principalId, seq],
  );
};

export const identityProjectors: Record<string, Projector> = {
  /** 邀请邮件里的邮箱成为商家的登录账号；邮箱依法删除后账号随之消失 */
  async SupplierInvited(tx, e, priv) {
    await upsertAccount(tx, "supplier", String(e.public.supplierId), priv?.email, e.seq);
  },
  async PartnerRegistered(tx, e, priv) {
    await upsertAccount(tx, "partner", String(e.public.partnerId), priv?.email, e.seq);
  },
  async MandateIssued(tx, e) {
    const p = e.public as Record<string, unknown>;
    await tx.query(
      `INSERT INTO mandates_view (id, principal, agent_id, agent_name, agent_key, oauth_client_id, scopes, expires_at, issued_seq, limits)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10::jsonb)`,
      [p.mandateId, p.principal, p.agentId, p.agentName, p.agentKey ?? null, p.oauthClientId ?? null, JSON.stringify(p.scopes), p.expiresAt, e.seq, p.limits ? JSON.stringify(p.limits) : null],
    );
  },
  async MandateRevoked(tx, e) {
    await tx.query("UPDATE mandates_view SET revoked_at = $2 WHERE id = $1", [e.public.mandateId, e.occurredAt]);
  },
};
