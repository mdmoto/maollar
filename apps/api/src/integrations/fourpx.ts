import { createHash } from "node:crypto";
import type { CarrierQuoter } from "@maollar/domain";

/**
 * 4PX（递四方）开放平台运费试算（负责人 2026-12-03：0.9 已接入过，1.0 重新实现，只参考接口用法）。
 *   POST {base}/router/api/service?method=ds.xms.estimated_cost.get&app_key&v=1.0.0&timestamp&format=json&sign
 *   sign = MD5(按参数名排序拼接 "名值" + 请求体 + app_secret)
 *   请求体：country_code、weight（克）、post_code、city、state_or_province、长宽高（厘米）、cargocode=P
 *   返回：result = "1" 表示成功；data 为线路数组（可能是 JSON 字符串），lump_sum_fee 为总运费（人民币）
 * MD5 用 node:crypto（Workers 开启 nodejs_compat 后可用）。尚未用 1.0 的密钥实测（docs/07）。
 * 接口没接通或出错时，由 withReferenceRates 改用参考运价估算（生产环境除外）。
 */
export type FourPxConfig = { appKey: string; appSecret: string; baseUrl?: string; fetch?: typeof fetch };

const METHOD = "ds.xms.estimated_cost.get";
const VERSION = "1.0.0";

export function fourPxSign(params: Record<string, string>, body: string, secret: string) {
  const sorted = Object.keys(params)
    .sort()
    .map((k) => `${k}${params[k]}`)
    .join("");
  return createHash("md5").update(sorted + body + secret, "utf8").digest("hex");
}

export function fourPxQuoter(cfg: FourPxConfig): CarrierQuoter {
  const http = cfg.fetch ?? fetch;
  const base = cfg.baseUrl ?? "https://open.4px.com";
  return async (req) => {
    const body = JSON.stringify({
      request_no: "",
      country_code: req.country,
      weight: String(Math.max(1, Math.round(Number(req.weightKg) * 1000))),
      ...(req.postalCode ? { post_code: req.postalCode } : {}),
      ...(req.city ? { city: req.city } : {}),
      ...(req.state ? { state_or_province: req.state } : {}),
      // 包裹尺寸（厘米，取整）；不知道尺寸时按 10×10×10
      length: String(Math.max(1, Math.ceil(req.dimsCm?.length ?? 10))),
      width: String(Math.max(1, Math.ceil(req.dimsCm?.width ?? 10))),
      height: String(Math.max(1, Math.ceil(req.dimsCm?.height ?? 10))),
      cargocode: "P",
    });
    const params = { app_key: cfg.appKey, format: "json", method: METHOD, timestamp: String(Date.now()), v: VERSION };
    const sign = fourPxSign(params, body, cfg.appSecret);
    const url = `${base}/router/api/service?${new URLSearchParams({ ...params, sign })}`;
    const res = await http(url, { method: "POST", headers: { "content-type": "application/json" }, body });
    if (!res.ok) throw new Error(`4PX HTTP ${res.status}`);
    const json = (await res.json()) as { result?: string | number; msg?: string; errors?: { error_code?: string; error_msg?: string }[]; data?: unknown };
    // 出错时把 4PX 的错误码和说明带出来（不含密钥），/health 里能看到
    if (String(json.result) !== "1") {
      const err = json.errors?.[0];
      throw new Error(`4PX: ${[json.msg, err?.error_code, err?.error_msg].filter(Boolean).join(" · ") || "request failed"}`);
    }
    const data = (typeof json.data === "string" ? JSON.parse(json.data) : json.data) as ({ logistics_product_code?: string; lump_sum_fee?: number | string } & Record<string, unknown>)[] | null;
    return (data ?? [])
      .filter((d) => d.logistics_product_code && Number(d.lump_sum_fee) > 0)
      .map((d) => ({ route: String(d.logistics_product_code), currency: "CNY" as const, cost: Number(d.lump_sum_fee).toFixed(2), info: routeInfo(d) }));
  };
}

/**
 * 线路的其他信息（名称、时效等），原样保留简单字段，随报价存进缓存（docs/07 B25）。
 * 4PX 文档没写清时效字段的名字，先全部保留，看到真实返回后再挑出时效显示给买家。
 */
function routeInfo(d: Record<string, unknown>) {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(d)) {
    if (k === "logistics_product_code" || k === "lump_sum_fee") continue;
    if (typeof v === "number") out[k] = v;
    else if (typeof v === "string" && v.length <= 120) out[k] = v;
  }
  return out;
}
