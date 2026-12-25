import { rowToEvent, type Actor, type AppendInput, type Sql, type StoredEvent } from "@maollar/core";
import { canonicalJson, sha256Hex, type Json } from "@maollar/shared";
import { z } from "zod";

/** 领域错误：带 HTTP 状态和稳定错误码，接口层原样返回 */
export type DomainErrorCode =
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "FORBIDDEN"
  | "INVALID_STATE"
  | "HUMAN_ATTESTATION_REQUIRED"
  | "CONTENT_CHANGED"
  | "INCOMPLETE"
  | "FIELD_LOCKED"
  | "INVALID_REFERENCE"
  | "FX_UNAVAILABLE"
  | "EXCHANGE_PAUSED"
  | "EXCHANGE_ON_HOLD"
  | "EXCHANGE_LIMIT"
  | "INSUFFICIENT_MAOCOIN"
  | "MANDATE_LIMIT";

const STATUS: Record<DomainErrorCode, number> = {
  NOT_FOUND: 404,
  ALREADY_EXISTS: 409,
  FORBIDDEN: 403,
  INVALID_STATE: 409,
  HUMAN_ATTESTATION_REQUIRED: 403,
  CONTENT_CHANGED: 409,
  INCOMPLETE: 422,
  FIELD_LOCKED: 422,
  INVALID_REFERENCE: 422,
  FX_UNAVAILABLE: 503,
  EXCHANGE_PAUSED: 503,
  EXCHANGE_ON_HOLD: 423,
  EXCHANGE_LIMIT: 422,
  INSUFFICIENT_MAOCOIN: 422,
  MANDATE_LIMIT: 422,
};

export class DomainError extends Error {
  readonly status: number;
  constructor(
    readonly code: DomainErrorCode,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "DomainError";
    this.status = STATUS[code];
  }
}

// ---------- 通用结构 ----------

export const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const usd = z.string().regex(/^\d+(\.\d{1,8})?$/);
export const decimal = z.string().regex(/^\d+(\.\d{1,8})?$/);
export const mime = z.string().regex(/^[a-z]+\/[a-z0-9.+-]+$/).max(100);
export const bytes = z.number().int().min(1).max(5_000_000_000);
export const reasonCode = z.string().regex(/^[A-Z_]{2,40}$/);

/** 多语言文本：键为 BCP-47 语言代码。商家用中文即可，其他语言由 AI 生成 */
export const localized = (max: number) =>
  z.record(z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/), z.string().min(1).max(max)).refine((v) => Object.keys(v).length > 0, "at least one language");

/** 来源等级（docs/06 §8） */
export const provenanceLevel = z.enum(["ai_inferred", "supplier_declared", "evidence_backed"]);
export type ProvenanceLevel = z.infer<typeof provenanceLevel>;

// ---------- 身份与权限 ----------

/** 商家本人或替商家代办的 AI */
export function actsForSupplier(actor: Actor, supplierId: string) {
  return (
    (actor.kind === "supplier" && actor.id === supplierId) ||
    (actor.kind === "agent" && actor.onBehalfOf === `supplier:${supplierId}`)
  );
}

export function requireSupplier(actor: Actor, supplierId: string) {
  if (!actsForSupplier(actor, supplierId)) throw new DomainError("FORBIDDEN", "not acting for this supplier");
}

/** 确认属实只能由商家本人完成，AI 不能代签 */
export function requireHumanSupplier(actor: Actor, supplierId: string) {
  if (actor.kind === "agent") throw new DomainError("HUMAN_ATTESTATION_REQUIRED", "attestation must be made by the supplier, not an agent");
  if (actor.kind !== "supplier" || actor.id !== supplierId) throw new DomainError("FORBIDDEN", "only the supplier can attest");
}

export function requireAdmin(actor: Actor) {
  if (actor.kind !== "admin") throw new DomainError("FORBIDDEN", "admin only");
}

/** AI 写入的内容默认为 AI 推断，商家本人写入的为商家声明 */
export const defaultProvenance = (actor: Actor): ProvenanceLevel => (actor.kind === "agent" ? "ai_inferred" : "supplier_declared");

// ---------- 事件流 ----------

export async function loadStream(db: Sql, streamType: string, streamId: string): Promise<StoredEvent[]> {
  const { rows } = await db.query("SELECT * FROM events WHERE stream_type = $1 AND stream_id = $2 ORDER BY stream_version", [
    streamType,
    streamId,
  ]);
  return rows.map(rowToEvent);
}

export function newId(prefix: string) {
  const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `${prefix}_${[...bytes].map((b) => alphabet[b % alphabet.length]).join("")}`;
}

/** 去掉值为 undefined 的键，保证事件内容可以规范化哈希 */
export function clean<T extends Record<string, unknown>>(o: T): { [key: string]: Json } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [key: string]: Json };
}

export const contentHash = (content: Json) => sha256Hex(canonicalJson(content));

/** idempotencyChecked：调用方刚在事务外查过这个键、确认还没用过（见接口层 once），内核不必再查 */
export type CommandOptions = { idempotencyKey?: string | null; idempotencyChecked?: boolean };

export function eventInput(
  actor: Actor,
  streamType: string,
  streamId: string,
  expectedVersion: number,
  type: string,
  pub: Record<string, unknown>,
  opts: CommandOptions & { private?: Record<string, unknown> | undefined } = {},
): AppendInput {
  return clean({
    streamType,
    streamId,
    expectedVersion,
    type,
    public: clean(pub),
    private: opts.private ? clean(opts.private) : undefined,
    actor,
    idempotency: opts.idempotencyKey
      ? { scope: `${actor.kind}:${actor.id}`, key: opts.idempotencyKey, ...(opts.idempotencyChecked ? { checked: true } : {}) }
      : undefined,
  }) as unknown as AppendInput;
}
