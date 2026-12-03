/**
 * 兑换页推荐的钱包（docs/06 §13.8）：只列用户自己掌握私钥的 Solana 钱包，不列交易所。
 * referral 是钱包商给的推荐链接（docs/07 A29，负责人申请后填入），必须指向官方域名；不符合时退回官方网址。
 */
export type WalletInfo = { id: string; name: string; site: string; referral: string | null };

export const WALLETS: WalletInfo[] = [
  { id: "phantom", name: "Phantom", site: "https://phantom.com", referral: null },
  { id: "solflare", name: "Solflare", site: "https://solflare.com", referral: null },
  { id: "backpack", name: "Backpack", site: "https://backpack.app", referral: null },
];

/** 推荐链接只有在官方域名（或其子域名）下才使用 */
export function walletLink(w: WalletInfo): string {
  if (!w.referral) return w.site;
  try {
    const official = new URL(w.site).hostname;
    const u = new URL(w.referral);
    return u.protocol === "https:" && (u.hostname === official || u.hostname.endsWith(`.${official}`)) ? u.toString() : w.site;
  } catch {
    return w.site;
  }
}
