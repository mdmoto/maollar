import { sha256Hex } from "@maollar/shared";

/**
 * 文件存储：内容寻址，键 = sha256/<哈希>。写入时校验哈希和大小，不一致则拒绝。
 * 生产用 Cloudflare R2（私有桶，R2 自己校验 SHA-256），测试用内存实现。
 */
export interface FileStore {
  put(sha256: string, body: ReadableStream | Uint8Array, meta: { mime: string; bytes: number }): Promise<void>;
  head(sha256: string): Promise<{ mime: string; bytes: number } | null>;
  get(sha256: string): Promise<{ body: ReadableStream; mime: string; bytes: number } | null>;
}

export const storageKey = (sha256: string) => `sha256/${sha256}`;

/** 允许的文件类型与大小上限（经 Worker 上传，单个请求上限 100 MB） */
export const ALLOWED_MIME: Record<string, number> = {
  "image/jpeg": 30_000_000,
  "image/png": 30_000_000,
  "image/webp": 30_000_000,
  "image/heic": 30_000_000,
  "image/avif": 30_000_000,
  "video/mp4": 100_000_000,
  "video/quicktime": 100_000_000,
  "application/pdf": 50_000_000,
  "text/csv": 20_000_000,
  "text/plain": 5_000_000,
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": 20_000_000,
};

type R2Like = {
  put(key: string, value: ReadableStream | Uint8Array, opts: { sha256: string; httpMetadata: { contentType: string } }): Promise<unknown>;
  head(key: string): Promise<{ size: number; httpMetadata?: { contentType?: string } } | null>;
  get(key: string): Promise<{ body: ReadableStream; size: number; httpMetadata?: { contentType?: string } } | null>;
};

export function r2Store(bucket: R2Like): FileStore {
  return {
    async put(sha256, body, meta) {
      // R2 校验 sha256，不一致时抛错
      await bucket.put(storageKey(sha256), body, { sha256, httpMetadata: { contentType: meta.mime } });
      const h = await bucket.head(storageKey(sha256));
      if (!h || h.size !== meta.bytes) throw new Error("stored size does not match");
    },
    async head(sha256) {
      const h = await bucket.head(storageKey(sha256));
      return h ? { mime: h.httpMetadata?.contentType ?? "application/octet-stream", bytes: h.size } : null;
    },
    async get(sha256) {
      const o = await bucket.get(storageKey(sha256));
      return o ? { body: o.body, mime: o.httpMetadata?.contentType ?? "application/octet-stream", bytes: o.size } : null;
    },
  };
}

export function memoryStore(): FileStore & { objects: Map<string, { data: Uint8Array; mime: string }> } {
  const objects = new Map<string, { data: Uint8Array; mime: string }>();
  const toBytes = async (b: ReadableStream | Uint8Array) => (b instanceof Uint8Array ? b : new Uint8Array(await new Response(b).arrayBuffer()));
  return {
    objects,
    async put(sha256, body, meta) {
      const data = await toBytes(body);
      if ((await sha256Hex(data)) !== sha256) throw new Error("sha256 mismatch");
      if (data.length !== meta.bytes) throw new Error("size mismatch");
      objects.set(sha256, { data, mime: meta.mime });
    },
    async head(sha256) {
      const o = objects.get(sha256);
      return o ? { mime: o.mime, bytes: o.data.length } : null;
    },
    async get(sha256) {
      const o = objects.get(sha256);
      return o ? { body: new Response(o.data as BufferSource).body!, mime: o.mime, bytes: o.data.length } : null;
    },
  };
}
