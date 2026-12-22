/** 界面用语：用商家熟悉的说法，不出现系统内部名词 */
export const PRODUCT_STATUS: Record<string, { text: string; tone: string }> = {
  draft: { text: "待确认", tone: "" },
  attested: { text: "审核中", tone: "wait" },
  approved: { text: "在售", tone: "live" },
  rejected: { text: "未通过", tone: "no" },
  delisted: { text: "已下架", tone: "" },
};

export const ORDER_STATUS: Record<string, string> = {
  placed: "待付款",
  paid: "待发货",
  shipped: "已发货",
  delivered: "已收货",
  refunded: "已退款",
  cancelled: "已取消",
};

export const MARKETS: { code: "US" | "TH" | "SA"; name: string }[] = [
  { code: "US", name: "美国" },
  { code: "TH", name: "泰国" },
  { code: "SA", name: "沙特" },
];

export const FACT_NAMES: Record<string, string> = {
  "schema:brand": "品牌",
  "schema:model": "型号",
  "schema:material": "材质",
  "schema:color": "颜色",
  "schema:size": "尺码",
  "schema:weight": "净重",
  "schema:width": "宽",
  "schema:height": "高",
  "schema:depth": "长",
  "schema:countryOfOrigin": "产地",
  "gs1:gtin": "条码",
  "gs1:netContent": "容量",
  "x:packageWeight": "包装后重量",
  "x:warranty": "保修",
};

export const UNITS: Record<string, string> = { KGM: "千克", GRM: "克", CMT: "厘米", MMT: "毫米", MTR: "米", MLT: "毫升", LTR: "升", H87: "件" };

export const COUNTRIES: Record<string, string> = { CN: "中国", US: "美国", TH: "泰国", SA: "沙特" };

/** 确认前还缺的东西，说成商家要做的事 */
export function missingText(m: string): string {
  if (m === "details") return "商品名称和介绍";
  if (m === "image") return "至少一张商品照片";
  if (m === "sku") return "至少一个规格";
  if (m.startsWith("cost:")) return "出厂价";
  if (m.startsWith("fact:")) return FACT_NAMES[m.split(":").slice(2).join(":")] ?? "商品参数";
  if (m === "profile") return "公司资料";
  if (m === "business_license") return "营业执照照片";
  return m;
}

export const SUPPLIER_STATUS: Record<string, string> = {
  invited: "已受邀",
  joined: "资料未提交",
  submitted: "资料审核中",
  approved: "已通过审核",
  rejected: "资料未通过",
};
