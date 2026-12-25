import type { Fact, Sku } from "./api";
import type { MessageKey } from "./messages";

type T = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** 商家所在省份：资料里是中文，买家端显示拼音 */
const PROVINCES: Record<string, string> = {
  北京: "Beijing", 天津: "Tianjin", 上海: "Shanghai", 重庆: "Chongqing", 河北: "Hebei", 山西: "Shanxi", 辽宁: "Liaoning", 吉林: "Jilin",
  黑龙江: "Heilongjiang", 江苏: "Jiangsu", 浙江: "Zhejiang", 安徽: "Anhui", 福建: "Fujian", 江西: "Jiangxi", 山东: "Shandong", 河南: "Henan",
  湖北: "Hubei", 湖南: "Hunan", 广东: "Guangdong", 海南: "Hainan", 四川: "Sichuan", 贵州: "Guizhou", 云南: "Yunnan", 陕西: "Shaanxi",
  甘肃: "Gansu", 青海: "Qinghai", 台湾: "Taiwan", 内蒙古: "Inner Mongolia", 广西: "Guangxi", 西藏: "Tibet", 宁夏: "Ningxia", 新疆: "Xinjiang",
  香港: "Hong Kong", 澳门: "Macau",
};

/** "保定, 河北, CN" → "Hebei, China" */
export function place(location: string, t: T, lang = "en") {
  const parts = location.split(",").map((s) => s.trim());
  const province = parts[1] ?? "";
  const en = PROVINCES[province.replace(/(省|市|自治区)$/, "")] ?? province;
  if (lang === "ar") return [en && `\u2068${en}\u2069`, t("country.CN")].filter(Boolean).join("، ");
  return [en, t("country.CN")].filter(Boolean).join(", ");
}

const UNITS: Record<string, string> = { CMT: "cm", MMT: "mm", MTR: "m", KGM: "kg", GRM: "g", MLT: "ml", LTR: "L", H87: "pcs" };

export function factName(key: string, t: T) {
  const k = `fact.${key}` as MessageKey;
  const v = t(k);
  return v === k ? key.replace(/^(x|schema|gs1):/, "").replace(/([A-Z])/g, " $1").toLowerCase() : v;
}

export function factValue(f: Fact, t: T) {
  if (f.key === "schema:countryOfOrigin") {
    const k = `country.${f.value}` as MessageKey;
    const v = t(k);
    return v === k ? f.value : v;
  }
  return f.unit ? `${f.value} ${UNITS[f.unit] ?? f.unit}` : f.value;
}

/** 规格名称：属性 color=celadon 优先用同名事实的本地化值（schema:color → "Celadon"） */
export function optionLabel(sku: Sku): string | null {
  const parts = Object.entries(sku.attributes).map(([k, v]) => sku.facts.find((f) => f.key === `schema:${k}`)?.value ?? v);
  return parts.length ? parts.join(" / ") : null;
}

/** 把若干金额按"最大余数法"分到分，保证显示出来的各项相加正好等于总价 */
export function allocateCents(parts: string[], total: string): number[] {
  const toMicro = (s: string) => {
    const [i, f = ""] = s.split(".");
    return BigInt(i!) * 100000000n + BigInt((f + "00000000").slice(0, 8));
  };
  const micros = parts.map(toMicro);
  const totalCents = Number((toMicro(total) + 500000n) / 1000000n);
  const floors = micros.map((m) => Number(m / 1000000n));
  let left = totalCents - floors.reduce((a, b) => a + b, 0);
  const order = micros.map((m, i) => ({ i, r: Number(m % 1000000n) })).sort((a, b) => b.r - a.r);
  const out = [...floors];
  for (const { i } of order) {
    if (left <= 0) break;
    out[i]! += 1;
    left--;
  }
  return out.map((c) => c / 100);
}

/**
 * 平台图片取缩小版：瀑布流、购物车用 480，详情页用 1200（docs/07 B10）。
 * 只对平台自己的 /media/ 地址加参数；商家没上传缩小版时接口会给原图。
 */
export function sized(url: string, width: 480 | 1200): string {
  if (!/\/media\/[0-9a-f]{64}$/.test(url)) return url;
  return `${url}?w=${width}`;
}
