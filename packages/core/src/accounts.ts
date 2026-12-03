/**
 * 账户编码：资产:类别:对象:用途。账户属性由编码决定，创建时写入 ledger_accounts，之后不可改。
 */
export type AccountPolicy = { asset: string; noNegative: boolean; locked: boolean };

const PATTERNS: Array<[RegExp, Omit<AccountPolicy, "asset">]> = [
  [/^USD:platform:profit$/, { noNegative: false, locked: true }],
  [/^USD:clearing:[a-z0-9_-]+$/, { noNegative: true, locked: false }],
  [/^USD:fund:reserve$/, { noNegative: true, locked: false }],
  [/^USD:ops:budget$/, { noNegative: false, locked: false }],
  [/^USD:supplier:[A-Za-z0-9_-]+:payable$/, { noNegative: false, locked: false }],
  [/^USD:external:(buyers|provider_fees|sponsor|suppliers)$/, { noNegative: false, locked: false }],
  [/^MAOCOIN:external:(mint|onchain)$/, { noNegative: false, locked: false }],
  [/^MAOCOIN:issuance:tier:\d+$/, { noNegative: true, locked: false }],
  [/^MAOCOIN:buyer:[A-Za-z0-9_-]+:available$/, { noNegative: true, locked: false }],
  [/^MAOCOIN:buyer:[A-Za-z0-9_-]+:debt$/, { noNegative: false, locked: false }],
];

export function accountPolicy(code: string): AccountPolicy {
  for (const [pattern, policy] of PATTERNS) {
    if (pattern.test(code)) return { asset: code.split(":")[0]!, ...policy };
  }
  throw new Error(`unknown account code: ${code}`);
}

export const acct = {
  clearing: (provider: string) => `USD:clearing:${provider}`,
  payable: (supplierId: string) => `USD:supplier:${supplierId}:payable`,
  fund: "USD:fund:reserve",
  ops: "USD:ops:budget",
  profit: "USD:platform:profit",
  buyers: "USD:external:buyers",
  providerFees: "USD:external:provider_fees",
  sponsor: "USD:external:sponsor",
  suppliersPaid: "USD:external:suppliers",
  mint: "MAOCOIN:external:mint",
  /** 已兑换为链上 MAO 的部分 */
  onchain: "MAOCOIN:external:onchain",
  pool: (tier: number) => `MAOCOIN:issuance:tier:${tier}`,
  available: (buyerRef: string) => `MAOCOIN:buyer:${buyerRef}:available`,
  debt: (buyerRef: string) => `MAOCOIN:buyer:${buyerRef}:debt`,
};
