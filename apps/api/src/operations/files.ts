import { fromBase64, sha256Hex } from "@maollar/shared";
import { z } from "zod/v4";
import { ownerOf, saveFile } from "../files/service.js";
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

/** 允许的缩小版宽度：480 给瀑布流，1200 给商品详情 */
export const VARIANT_WIDTHS = [480, 1200] as const;
const hex = z.string().regex(/^[0-9a-f]{64}$/);

export const filesAddVariants = defineOperation({
  id: "files.addVariants",
  kind: "command",
  idempotency: "none",
  audience: ["supplier", "agent", "partner", "admin"],
  scope: "catalog.write",
  summary: {
    en: "Register smaller copies of an uploaded image (480 and 1200 px wide), made by the uploader. Public image URLs with ?w=480 or ?w=1200 then serve the smaller copy.",
    zh: "登记已上传图片的缩小版（宽 480、1200 像素，由上传方生成）。公开图片地址带 ?w=480 或 ?w=1200 时就给缩小版。",
  },
  input: z.object({ sha256: hex, variants: z.array(z.object({ width: z.union([z.literal(480), z.literal(1200)]), sha256: hex })).min(1).max(2) }),
  output: z.object({ saved: z.array(z.number().int()) }),
  async handler(input, ctx) {
    const db = ctx.db();
    const owner = ownerOf(ctx.actor!);
    const shas = [input.sha256, ...input.variants.map((v) => v.sha256)];
    // 原图和缩小版都必须是调用方自己上传的图片
    const { rows } = await db.query<{ sha256: string; mime: string; width: number | null }>(
      "SELECT f.sha256, f.mime, f.width FROM files f JOIN file_owners o ON o.sha256 = f.sha256 AND o.owner = $2 WHERE f.sha256 = ANY($1::text[])",
      [shas, owner],
    );
    const by = new Map(rows.map((r) => [r.sha256, r]));
    const original = by.get(input.sha256);
    if (!original || !original.mime.startsWith("image/")) throw new ApiError(404, "NOT_FOUND", "upload the original image first");
    const saved: number[] = [];
    for (const v of input.variants) {
      const f = by.get(v.sha256);
      if (!f || !f.mime.startsWith("image/")) throw new ApiError(404, "NOT_FOUND", `upload the ${v.width}px copy first`);
      // 缩小版必须真的更小：宽度不超过目标、也不超过原图
      if (!f.width || f.width > v.width || (original.width && f.width > original.width)) {
        throw new ApiError(400, "INVALID_INPUT", `the ${v.width}px copy is ${f.width ?? "?"} px wide`);
      }
      await db.query(
        "INSERT INTO media_variants (sha256, width, variant_sha256) VALUES ($1, $2, $3) ON CONFLICT (sha256, width) DO UPDATE SET variant_sha256 = EXCLUDED.variant_sha256, created_at = now()",
        [input.sha256, v.width, v.sha256],
      );
      saved.push(v.width);
    }
    return { saved };
  },
});

export const FILE_OPERATIONS = [filesUploadBase64, filesAddVariants] as const;
