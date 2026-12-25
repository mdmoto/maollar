/** 接口客户端：查询用 GET，写操作用 POST 并自动带幂等键；文件按 SHA-256 上传 */
export const API_BASE = ((import.meta.env.VITE_API_BASE as string | undefined) ?? "http://localhost:8787").replace(/\/$/, "");
export const SOURCE_URL = "https://github.com/mdmoto/maollar";

const TOKEN_KEY = "maollar.supplier.token";

function readToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}
let token = readToken();

export function setToken(t: string | null) {
  token = t;
  try {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* 隐私模式下无法保存，本次会话仍可用 */
  }
}
export const hasToken = () => Boolean(token);

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

async function send<T>(method: "GET" | "POST" | "PUT", path: string, body?: BodyInit, headers: Record<string, string> = {}): Promise<T> {
  const h: Record<string, string> = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { method, headers: h, ...(body !== undefined ? { body } : {}) });
  } catch {
    throw new ApiError(0, "NETWORK", "网络连接失败");
  }
  const data = (await res.json().catch(() => ({}))) as { error?: { code: string; message: string; detail?: unknown } };
  if (!res.ok) {
    const e = data.error ?? { code: "HTTP_" + res.status, message: res.statusText };
    if (e.code === "INVALID_SESSION") setToken(null);
    throw new ApiError(res.status, e.code, e.message, e.detail);
  }
  return data as T;
}

export function query<T>(op: string, input: Record<string, unknown> = {}) {
  const qs = new URLSearchParams(
    Object.entries(input)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, typeof v === "object" ? JSON.stringify(v) : String(v)]),
  );
  return send<T>("GET", `/v1/${op}${qs.size ? "?" + qs : ""}`);
}

export function command<T>(op: string, input: Record<string, unknown> = {}) {
  return send<T>("POST", `/v1/${op}`, JSON.stringify(input), { "content-type": "application/json", "idempotency-key": crypto.randomUUID() });
}

const ACCEPTED: Record<string, string> = {
  "image/jpeg": "照片",
  "image/png": "照片",
  "image/webp": "照片",
  "image/heic": "照片",
  "video/mp4": "视频",
  "video/quicktime": "视频",
  "application/pdf": "PDF",
  "text/csv": "表格",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "表格",
};
export const acceptAttr = Object.keys(ACCEPTED).join(",");
export const kindOf = (mime: string) => ACCEPTED[mime] ?? null;

const shaOf = async (buf: ArrayBuffer) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function upload(file: File) {
  if (!kindOf(file.type)) throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", `不支持的文件：${file.name}`);
  const buf = await file.arrayBuffer();
  const sha256 = await shaOf(buf);
  await send("PUT", `/v1/files/${sha256}`, buf, { "content-type": file.type });
  // 照片顺手生成缩小版（瀑布流 480、详情 1200 像素宽）；失败不影响上传，买家端会退回用原图（docs/07 B10）
  if (file.type.startsWith("image/")) await addVariants(file, sha256).catch((e) => console.warn("variants skipped", e));
  return { sha256, mime: file.type, bytes: file.size };
}

/** 在浏览器里把照片缩小到给定宽度；照片本来就不比这宽时返回 null。按照片里记录的方向摆正，不带拍摄信息（如定位） */
async function shrink(file: File, width: number): Promise<Blob | null> {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  try {
    if (bmp.width <= width) return null;
    const height = Math.round((bmp.height * width) / bmp.width);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const g = canvas.getContext("2d");
    if (!g) return null;
    g.imageSmoothingQuality = "high";
    g.drawImage(bmp, 0, 0, width, height);
    const out = (type: string, q: number) => new Promise<Blob | null>((ok) => canvas.toBlob(ok, type, q));
    // WebP 体积小且保留透明背景；浏览器不支持时 PNG 原图用 PNG（保留透明），其他用 JPEG
    const webp = await out("image/webp", 0.82);
    if (webp && webp.type === "image/webp") return webp;
    return out(file.type === "image/png" ? "image/png" : "image/jpeg", 0.85);
  } finally {
    bmp.close();
  }
}

async function addVariants(file: File, sha256: string) {
  const variants: { width: number; sha256: string }[] = [];
  for (const width of [480, 1200]) {
    const blob = await shrink(file, width);
    if (!blob) continue;
    const buf = await blob.arrayBuffer();
    const sha = await shaOf(buf);
    await send("PUT", `/v1/files/${sha}`, buf, { "content-type": blob.type });
    variants.push({ width, sha256: sha });
  }
  if (variants.length) await command("files.addVariants", { sha256, variants });
}

/** 把接口错误说成商家看得懂的话 */
export function explain(e: unknown): string {
  if (!(e instanceof ApiError)) return "出了点问题，请稍后再试";
  const map: Record<string, string> = {
    NETWORK: "网络连接失败，请检查网络后重试",
    INVALID_CREDENTIALS: "验证码不对或已过期，请重新获取",
    RATE_LIMITED: "请求太频繁，请一分钟后再试",
    MAILER_UNAVAILABLE: "邮件服务暂未开通，请联系平台",
    INVALID_SESSION: "登录已过期，请重新登录",
    UNAUTHENTICATED: "请先登录",
    FORBIDDEN: "没有权限进行这个操作",
    FILE_TOO_LARGE: "文件太大",
    UNSUPPORTED_MEDIA_TYPE: e.message,
    HASH_MISMATCH: "文件上传不完整，请重试",
    INTAKE_UNAVAILABLE: "整理助手暂未开通，请联系平台",
    CONTENT_CHANGED: "内容刚刚有变动，请重新核对后再盖章",
    INCOMPLETE: "信息还不完整",
    FIELD_LOCKED: "审核通过后公司名称和所在地不能自行修改，请联系平台",
    FX_UNAVAILABLE: "暂时取不到汇率，请稍后再试",
  };
  return map[e.code] ?? e.message;
}

/** 私有文件（商家自己的照片）需要带登录凭证读取，转成本地地址给 <img> 用 */
export async function privateFileUrl(sha256: string): Promise<string | null> {
  try {
    const res = await fetch(`${API_BASE}/v1/files/${sha256}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    if (!res.ok) return null;
    return URL.createObjectURL(await res.blob());
  } catch {
    return null;
  }
}
