import { fromBase64, sha256Hex } from "@maollar/shared";
import { z } from "zod/v4";
import { saveFile } from "../files/service.js";
import { ALLOWED_MIME } from "../files/store.js";
import { ApiError, defineOperation } from "../protocol/registry.js";

/**
 * 小文件也可以直接通过 MCP 上传（base64，≤ 7 MB），方便只会调用工具的 AI。
 * 大文件（视频等）用 PUT /v1/files/{sha256}。
 */
export const filesUploadBase64 = defineOperation({
  id: "files.uploadBase64",
  kind: "command",
  audience: ["supplier", "agent", "partner", "admin"],
  scope: "catalog.write",
  summary: {
    en: "Upload a small file (≤ 7 MB) as base64 into private storage. Returns its sha256 for use in other operations. Larger files: PUT /v1/files/{sha256}.",
    zh: "以 base64 上传小文件（≤ 7 MB）到私有存储，返回 sha256 供其他操作引用。大文件用 PUT /v1/files/{sha256}。",
  },
  input: z.object({
    mime: z.enum(Object.keys(ALLOWED_MIME) as [string, ...string[]]),
    base64: z.string().max(10_000_000),
  }),
  output: z.object({ sha256: z.string(), mime: z.string(), bytes: z.number().int(), existed: z.boolean() }),
  async handler(input, ctx) {
    let data: Uint8Array;
    try {
      data = fromBase64(input.base64);
    } catch {
      throw new ApiError(400, "INVALID_INPUT", "base64 is malformed");
    }
    const sha256 = await sha256Hex(data);
    return saveFile(ctx.db(), ctx.services.files, ctx.actor!, sha256, data, input.mime, data.length);
  },
});

export const FILE_OPERATIONS = [filesUploadBase64] as const;
