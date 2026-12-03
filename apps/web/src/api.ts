/** 买家端调用 Maollar API：查询用 GET，写操作用 POST 并带幂等键 */
export const API_BASE: string = import.meta.env.VITE_API_BASE ?? "http://localhost:8787";
export const SOURCE_URL = "https://github.com/mdmoto/maollar";
export const GOOGLE_CLIENT_ID: string | undefined = import.meta.env.VITE_GOOGLE_CLIENT_ID || undefined;
export const APPLE_CLIENT_ID: string | undefined = import.meta.env.VITE_APPLE_CLIENT_ID || undefined;

const KEY = "maollar.buyer.token";
let token: string | null = null;
try {
  token = localStorage.getItem(KEY);
} catch {
  /* 无痕模式等情况下只在内存里保存 */
}
export function setToken(t: string | null) {
  token = t;
  try {
    if (t) localStorage.setItem(KEY, t);
    else localStorage.removeItem(KEY);
  } catch {
    /* 同上 */
  }
}
export const hasToken = () => token !== null;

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

async function send<T>(method: "GET" | "POST", op: string, input?: Record<string, unknown>): Promise<T> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  let url = `${API_BASE}/v1/${op}`;
  let body: string | undefined;
  if (method === "GET") {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(input ?? {})) if (v !== undefined) qs.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
    if ([...qs].length) url += `?${qs}`;
  } else {
    headers["content-type"] = "application/json";
    headers["idempotency-key"] = crypto.randomUUID();
    body = JSON.stringify(input ?? {});
  }
  let res: Response;
  try {
    res = await fetch(url, { method, headers, ...(body ? { body } : {}) });
  } catch {
    throw new ApiError(0, "NETWORK", "network error");
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: { code: string; message: string; detail?: unknown } };
  if (!res.ok) {
    if (res.status === 401) setToken(null);
    throw new ApiError(res.status, data.error?.code ?? "ERROR", data.error?.message ?? res.statusText, data.error?.detail);
  }
  return data;
}

export const query = <T>(op: string, input?: Record<string, unknown>) => send<T>("GET", op, input);
export const command = <T>(op: string, input?: Record<string, unknown>) => send<T>("POST", op, input);

// ---------- 接口返回的形状 ----------

export type Market = "US" | "TH" | "SA";
export type CatalogItem = { productId: string; title: string; category: string; supplierId: string; supplierName: string; location: string; fromPriceUsd: string | null; skuCount: number; image: string | null };
export type Price = {
  priceUsd: string;
  costUsd: string;
  costAmount: string;
  costCurrency: string;
  usdRate: string;
  rateAt: string;
  fixedFeesUsd: string;
  variableFeesUsd: string;
  variableFeeBps: number;
  fundReserveUsd: string;
  fundRateBps: number;
  operatingBudgetUsd: string;
  operatingRateBps: number;
  platformProfitUsd: string;
  version: number;
  tier: number;
};
export type Fact = { key: string; value: string; unit?: string; provenance: "ai_inferred" | "supplier_declared" | "evidence_backed" | string };
export type Sku = {
  skuId: string;
  attributes: Record<string, string>;
  facts: Fact[];
  evidence: { evidenceId: string; kind: string; sha256: string; factKeys: string[] }[];
  mediaIds: string[];
  moq: number | null;
  leadTimeDays: number | null;
  price: Price | null;
};
export type Product = {
  productId: string;
  title: string;
  description: string;
  category: string;
  supplier: { supplierId: string; name: string; location: string };
  attestation: { at: string; seq: number; contentHash: string } | null;
  media: { mediaId: string; sha256: string; mime: string; role: string; url: string; provenance: string }[];
  skus: Sku[];
  jsonLd: Record<string, unknown>;
};
export type Estimate = { market: string; minUsd: string; maxUsd: string; etaDays: { min: number; max: number }; mode: string; routes: number };
export type QuoteLine = { lineId: string; productId: string; skuId: string; supplierId: string; qty: number; unitPriceUsd: string; lineTotalUsd: string };
export type QuoteShipping = { supplierId: string; route?: string; priceUsd: string; weightKg: string; etaDays: { min: number; max: number } };
export type Quote = { market: Market; lines: QuoteLine[]; shipping: QuoteShipping[]; totals: { itemsUsd: string; shippingUsd: string; totalUsd: string } };
export type Address = { name: string; line1: string; line2?: string; city: string; region?: string; postalCode?: string; country: Market; phone?: string; email?: string };
export type Order = {
  orderId: string;
  status: string;
  market: Market;
  lines: (QuoteLine & { costCurrency?: string })[];
  shipping: QuoteShipping[];
  shipments: { supplierId: string; carrier: string; trackingNumber: string | null; at?: string }[];
  totals: Quote["totals"] | null;
  payment: { provider: string; amountUsd: string } | null;
  refunds: { amountUsd: string }[];
  shipTo: Address | null;
  placedAt: string;
};
