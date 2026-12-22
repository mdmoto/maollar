/** 后台用语 */
export const SUPPLIER_STATUS: Record<string, { text: string; tone: string }> = {
  invited: { text: "已邀请", tone: "" },
  joined: { text: "填写资料中", tone: "" },
  submitted: { text: "待审核", tone: "wait" },
  approved: { text: "已通过", tone: "ok" },
  rejected: { text: "已驳回", tone: "no" },
  delisted: { text: "已下架", tone: "" },
};
export const PRODUCT_STATUS: Record<string, { text: string; tone: string }> = {
  draft: { text: "商家整理中", tone: "" },
  attested: { text: "待审核", tone: "wait" },
  approved: { text: "在售", tone: "ok" },
  rejected: { text: "已驳回", tone: "no" },
};
export const ORDER_STATUS: Record<string, { text: string; tone: string }> = {
  placed: { text: "待付款", tone: "" },
  paid: { text: "待发货", tone: "wait" },
  shipped: { text: "已发货", tone: "" },
  delivered: { text: "已收货", tone: "ok" },
  refunded: { text: "已退款", tone: "no" },
  cancelled: { text: "已取消", tone: "" },
};
export const MARKET: Record<string, string> = { US: "美国", TH: "泰国", SA: "沙特" };

export const SUPPLIER_REASONS: [string, string][] = [
  ["LICENSE_UNCLEAR", "营业执照看不清或不完整"],
  ["NAME_MISMATCH", "公司名称与执照不一致"],
  ["LICENSE_INVALID", "执照过期或经营范围不符"],
  ["OTHER", "其他（在备注里写明）"],
];
export const PRODUCT_REASONS: [string, string][] = [
  ["FACTS_UNVERIFIED", "参数无法核实，需要补充证据"],
  ["IMAGES_MISLEADING", "图片与商品不符"],
  ["PROHIBITED_ITEM", "禁售或需要特殊资质的商品"],
  ["PRICE_ERROR", "出厂价明显有误"],
  ["OTHER", "其他（在备注里写明）"],
];

export const DOC_TYPES: Record<string, string> = {
  business_license: "营业执照",
  export_license: "进出口资质",
  brand_authorization: "品牌授权",
  quality_certificate: "质量证书",
  factory_photo: "工厂照片",
  other: "其他文件",
};
export const EVIDENCE_KINDS: Record<string, string> = {
  test_report: "检测报告",
  certificate: "证书",
  factory_video: "工厂视频",
  invoice: "发票",
  sample_photo: "样品照片",
  other: "其他",
};
export const PROVENANCE: Record<string, string> = { ai_inferred: "AI 识别", supplier_declared: "商家确认", evidence_backed: "有证据" };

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

/** 平台账户的中文名 */
export function accountName(code: string): string {
  const fixed: Record<string, string> = {
    "USD:fund:reserve": "猫刀基金拨备",
    "USD:ops:budget": "经营预算",
    "USD:platform:profit": "平台利润（锁定，恒为 0）",
    "USD:external:buyers": "买家付款（外部）",
    "USD:external:provider_fees": "支付渠道手续费（外部）",
    "USD:external:sponsor": "补贴方（外部）",
    "USD:external:suppliers": "已付商家（美元）",
    "CNY:external:suppliers": "已付商家（人民币）",
    "CNY:external:fx": "换汇买入的人民币",
    "USD:external:fx": "换汇卖出的美元",
    "USD:fx:CNY": "人民币应付预留的美元",
    "CNY:fx:USD": "尚未买入的人民币",
  };
  if (fixed[code]) return fixed[code];
  const m = /^USD:clearing:(.+)$/.exec(code);
  if (m) return `收款清算（${m[1]}）`;
  return code;
}

export const LIABILITY: { value: "buyer" | "supplier" | "platform"; text: string; detail: string }[] = [
  { value: "buyer", text: "买家责任", detail: "买家拿回退款额减去基金和经营预算在原交易中分得的部分（约 15%）" },
  { value: "supplier", text: "商家责任", detail: "买家全额退款，约 15% 从商家应付款中扣；不够扣时形成商家欠款，从后续结算扣回" },
  { value: "platform", text: "平台责任", detail: "买家全额退款，约 15% 由经营预算承担" },
];
