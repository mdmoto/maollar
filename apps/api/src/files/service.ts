import type { Actor, Db } from "@maollar/core";
import { ApiError, type OpContext } from "../protocol/registry.js";
import { ALLOWED_MIME, storageKey, type FileStore } from "./store.js";

/** 文件归属的委托人：商家本人或替商家代办的 AI 都归商家 */
export function ownerOf(actor: Actor): string {
  if (actor.kind === "agent") {
    if (!actor.onBehalfOf) throw new ApiError(403, "FORBIDDEN", "agent has no principal");
    return actor.onBehalfOf;
  }
  return `${actor.kind}:${actor.id}`;
}

export function checkUpload(mime: string, bytes: number) {
  const max = ALLOWED_MIME[mime];
  if (!max) throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", `type ${mime} is not accepted`, { accepted: Object.keys(ALLOWED_MIME) });
  if (!Number.isInteger(bytes) || bytes <= 0) throw new ApiError(411, "LENGTH_REQUIRED", "Content-Length is required");
  if (bytes > max) throw new ApiError(413, "FILE_TOO_LARGE", `limit for ${mime} is ${max} bytes`);
}

export async function saveFile(db: Db, store: FileStore, actor: Actor, sha256: string, body: ReadableStream | Uint8Array, mime: string, bytes: number) {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new ApiError(400, "INVALID_INPUT", "sha256 must be 64 lowercase hex characters");
  checkUpload(mime, bytes);
  const existing = await store.head(sha256);
  if (!existing) {
    try {
      await store.put(sha256, body, { mime, bytes });
    } catch {
      throw new ApiError(422, "HASH_MISMATCH", "the uploaded content does not match its sha256 or size");
    }
  }
  await db.query("INSERT INTO files (sha256, mime, bytes) VALUES ($1, $2, $3) ON CONFLICT (sha256) DO NOTHING", [sha256, existing?.mime ?? mime, existing?.bytes ?? bytes]);
  await db.query("INSERT INTO file_owners (sha256, owner, uploaded_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [
    sha256,
    ownerOf(actor),
    `${actor.kind}:${actor.id}`,
  ]);
  return { sha256, mime: existing?.mime ?? mime, bytes: existing?.bytes ?? bytes, existed: Boolean(existing) };
}

/** 业务操作引用文件时：必须已上传，且归属于调用方的委托人；返回类型、大小和存储键 */
export async function ownedFile(ctx: OpContext, sha256: string) {
  const actor = ctx.actor;
  if (!actor) throw new ApiError(401, "UNAUTHENTICATED", "authentication required");
  const { rows } = await ctx
    .db()
    .query<{ mime: string; bytes: number | string }>(
      "SELECT f.mime, f.bytes FROM files f JOIN file_owners o ON o.sha256 = f.sha256 WHERE f.sha256 = $1 AND o.owner = $2",
      [sha256, ownerOf(actor)],
    );
  const f = rows[0];
  if (!f) throw new ApiError(422, "FILE_NOT_UPLOADED", `upload ${sha256} first (PUT /v1/files/{sha256} or files.uploadBase64)`);
  return { sha256, mime: f.mime, bytes: Number(f.bytes), storageKey: storageKey(sha256) };
}
