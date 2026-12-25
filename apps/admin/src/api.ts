/** 接口客户端：查询用 GET，写操作用 POST 并自动带幂等键；文件按 SHA-256 上传 */
export const API_BASE = ((import.meta.env.VITE_API_BASE as string | undefined) ?? "http://localhost:8787").replace(/\/$/, "");
export const SOURCE_URL = "https://github.com/mdmoto/maollar";

const TOKEN_KEY = "maollar.admin.token";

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

/** key：需要安全重试的操作（如退款）由调用方固定同一个幂等键 */
export function command<T>(op: string, input: Record<string, unknown> = {}, key: string = crypto.randomUUID()) {
  return send<T>("POST", `/v1/${op}`, JSON.stringify(input), { "content-type": "application/json", "idempotency-key": key });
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

export async function upload(file: File) {
  if (!kindOf(file.type)) throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", `不支持的文件：${file.name}`);
  const buf = await file.arrayBuffer();
  const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("");
  await send("PUT", `/v1/files/${sha256}`, buf, { "content-type": file.type });
  return { sha256, mime: file.type, bytes: file.size };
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
    PASSKEY_REQUIRED: "需要先用通行密钥确认（退出后用通行密钥登录）",
    INVALID_PASSKEY: "通行密钥验证没通过，请重试",
    INVALID_CHALLENGE: "确认超时了，请重试",
    FILE_TOO_LARGE: "文件太大",
    UNSUPPORTED_MEDIA_TYPE: e.message,
    HASH_MISMATCH: "文件上传不完整，请重试",
    INTAKE_UNAVAILABLE: "整理助手暂未开通，请联系平台",
    CONTENT_CHANGED: "内容刚刚有变动，请重新核对后再盖章",
    INCOMPLETE: "信息还不完整",
    FIELD_LOCKED: "审核通过后公司名称和所在地不能自行修改，请联系平台",
    FX_UNAVAILABLE: "暂时取不到汇率，请稍后再试",
    INVALID_STATE: "当前状态下不能做这个操作（可能已被处理），请刷新",
    NOT_FOUND: "找不到这条记录",
    REFUND_EXCEEDS_CAPTURE: "退款金额超过了实收金额",
    PAYMENTS_UNAVAILABLE: "支付渠道尚未开通",
    PROVIDER_REFUND_FAILED: "账已记好，但支付渠道退款没成功。直接再点一次重试，不会重复记账",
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
