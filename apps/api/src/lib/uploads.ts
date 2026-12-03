import { sha256Hex } from "@maollar/shared";
import type { Ctx } from "./context.js";
import { HttpError } from "./http.js";

export const ALLOWED_TYPES: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export type StoredUpload = { key: string; sha256: string; contentType: string; size: number };

/** 读取 multipart 表单里的 file 字段，校验类型和大小，存入文件存储。 */
export async function storeUpload(c: Ctx, keyPrefix: string, field = "file"): Promise<{ upload: StoredUpload; form: Record<string, unknown> }> {
  const { files, config } = c.get("deps");
  const form = await c.req.parseBody();
  const file = form[field];
  if (!(file instanceof File)) throw new HttpError(400, "file_required");
  const ext = ALLOWED_TYPES[file.type];
  if (!ext) throw new HttpError(415, "unsupported_file_type", `allowed: ${Object.keys(ALLOWED_TYPES).join(", ")}`);
  if (file.size > config.maxUploadBytes) throw new HttpError(413, "file_too_large");
  const body = await file.arrayBuffer();
  const sha256 = await sha256Hex(new Uint8Array(body));
  const key = `${keyPrefix}/${sha256}.${ext}`;
  await files.put(key, body, file.type);
  return { upload: { key, sha256, contentType: file.type, size: file.size }, form };
}
