import { canonicalJson, leafHash, sha256Hex, type Json } from "@maollar/shared";

export type ActorKind = "buyer" | "agent" | "supplier" | "partner" | "admin" | "system" | "provider";
/**
 * 操作者。AI 代办时 kind = agent，onBehalfOf 写明委托人（如 "supplier:sup_x"），mandateId 写明所用授权凭证。
 */
export type Actor = { kind: ActorKind; id: string; mandateId?: string; onBehalfOf?: string };

export type StoredEvent = {
  seq: number;
  streamType: string;
  streamId: string;
  streamVersion: number;
  type: string;
  schemaVersion: number;
  public: { [key: string]: Json };
  privateCommitment: string | null;
  actor: Actor;
  causationId: string | null;
  correlationId: string | null;
  occurredAt: string;
  leafHash: string;
};

/** 时间统一为 UTC 毫秒 ISO 字符串，写入与重算一致。 */
export const normalizeTime = (t: string | Date) => new Date(t).toISOString();

/**
 * Merkle 叶子的原始数据（docs/06 §4）。只包含公开内容和私密内容的承诺值。
 * 改动这里等于改动日志格式，必须提升 v 并保留旧版本的验证逻辑。
 */
export function leafData(e: Omit<StoredEvent, "leafHash">): string {
  const actor: { [key: string]: Json } = { kind: e.actor.kind, id: e.actor.id };
  if (e.actor.mandateId) actor.mandateId = e.actor.mandateId;
  if (e.actor.onBehalfOf) actor.onBehalfOf = e.actor.onBehalfOf;
  return canonicalJson({
    v: 1,
    seq: e.seq,
    streamType: e.streamType,
    streamId: e.streamId,
    streamVersion: e.streamVersion,
    type: e.type,
    schemaVersion: e.schemaVersion,
    public: e.public,
    privateCommitment: e.privateCommitment,
    actor,
    causationId: e.causationId,
    correlationId: e.correlationId,
    occurredAt: e.occurredAt,
  });
}

export const eventLeafHash = (e: Omit<StoredEvent, "leafHash">) => leafHash(leafData(e));

/** 私密内容承诺值：sha256(salt ‖ 规范化私密内容)。删除盐和内容后，承诺值无法反推。 */
export const privateCommitment = (salt: string, payload: { [key: string]: Json }) =>
  sha256Hex(salt + canonicalJson(payload));

export function randomSalt(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function rowToEvent(r: Record<string, unknown>): StoredEvent {
  return {
    seq: Number(r.seq),
    streamType: String(r.stream_type),
    streamId: String(r.stream_id),
    streamVersion: Number(r.stream_version),
    type: String(r.type),
    schemaVersion: Number(r.schema_version),
    public: (typeof r.public === "string" ? JSON.parse(r.public) : r.public) as StoredEvent["public"],
    privateCommitment: (r.private_commitment as string | null) ?? null,
    actor: (typeof r.actor === "string" ? JSON.parse(r.actor) : r.actor) as Actor,
    causationId: (r.causation_id as string | null) ?? null,
    correlationId: (r.correlation_id as string | null) ?? null,
    occurredAt: normalizeTime(r.occurred_at as string | Date),
    leafHash: String(r.leaf_hash),
  };
}
