/**
 * 账户编码：资产:类别:对象:用途。账户属性由编码决定，创建时写入 ledger_accounts，之后不可改。
 */
export type AccountPolicy = { asset: string; noNegative: boolean; locked: boolean };

const PATTERNS: Array<[RegExp, Omit<AccountPolicy, "asset">]> = [
  [/^USD:platform:profit$/, { noNegative: false, locked: true }],
  [/^USD:clearing:[a-z0-9_-]+$/, { noNegative: true, locked: false }],
  [/^USD:fund:reserve$/, { noNegative: true, locked: false }],
  [/^USD:ops:budget$/, { noNegative: false, locked: false }],
  [/^(USD|CNY):supplier:[A-Za-z0-9_-]+:payable$/, { noNegative: false, locked: false }],
  [/^USD:external:(buyers|provider_fees|sponsor|suppliers|fx)$/, { noNegative: false, locked: false }],
  [/^CNY:external:(suppliers|fx)$/, { noNegative: false, locked: false }],
  /** 汇率敞口：为人民币应付款预留的美元，以及尚未买入的人民币 */
  [/^USD:fx:CNY$/, { noNegative: false, locked: false }],
  [/^CNY:fx:USD$/, { noNegative: false, locked: false }],
  [/^MAOCOIN:external:(mint|onchain)$/, { noNegative: false, locked: false }],
  [/^MAOCOIN:issuance:tier:\d+$/, { noNegative: true, locked: false }],
  [/^MAOCOIN:buyer:[A-Za-z0-9_-]+:available$/, { noNegative: true, locked: false }],
  /** 买家预付余额（负债）：不得为负 */
  [/^USD:buyer:[A-Za-z0-9_-]+:wallet$/, { noNegative: true, locked: false }],
  /** 应付物流商（平台统一物流，如 4PX） */
  [/^(USD|CNY):carrier:[a-z0-9]+:payable$/, { noNegative: false, locked: false }],
];

export function accountPolicy(code: string): AccountPolicy {
  for (const [pattern, policy] of PATTERNS) {
    if (pattern.test(code)) return { asset: code.split(":")[0]!, ...policy };
  }
  throw new Error(`unknown account code: ${code}`);
}

export const acct = {
  clearing: (provider: string) => `USD:clearing:${provider}`,
  payable: (supplierId: string, currency: "USD" | "CNY" = "USD") => `${currency}:supplier:${supplierId}:payable`,
  fund: "USD:fund:reserve",
  ops: "USD:ops:budget",
  profit: "USD:platform:profit",
  buyers: "USD:external:buyers",
  providerFees: "USD:external:provider_fees",
  sponsor: "USD:external:sponsor",
  suppliersPaid: "USD:external:suppliers",
  /** 人民币结算：已付给供应商、经 Airwallex 买入的人民币、为此卖出的美元 */
  suppliersPaidCny: "CNY:external:suppliers",
  cnyBought: "CNY:external:fx",
  usdSold: "USD:external:fx",
  /** 敞口：美元一侧（为人民币应付预留的美元）、人民币一侧（尚未买入的人民币，为负） */
  fxUsd: "USD:fx:CNY",
  fxCny: "CNY:fx:USD",
  mint: "MAOCOIN:external:mint",
  /** 已兑换为链上 MAO 的部分 */
  onchain: "MAOCOIN:external:onchain",
  pool: (tier: number) => `MAOCOIN:issuance:tier:${tier}`,
  available: (buyerRef: string) => `MAOCOIN:buyer:${buyerRef}:available`,
  wallet: (buyerRef: string) => `USD:buyer:${buyerRef}:wallet`,
  carrierPayable: (carrier: string, currency: "USD" | "CNY" = "USD") => `${currency}:carrier:${carrier}:payable`,
};
