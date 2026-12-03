import { siwsMessage } from "@maollar/shared";
import { getWallets } from "@wallet-standard/app";

/**
 * 浏览器里的 Solana 钱包（Wallet Standard）。只做两件事：读出地址、签一段文字。
 * 优先用钱包的 Sign-In With Solana（钱包自己核对网址），不支持时用 signMessage 签同样格式的文字。
 * 绝不请求签交易。
 */
type Account = { address: string; chains: readonly string[] };
type StdWallet = {
  name: string;
  icon: string;
  chains: readonly string[];
  accounts: readonly Account[];
  features: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
};
export type SolWallet = { name: string; icon: string; wallet: StdWallet };
export type Challenge = { domain: string; address: string; statement: string; uri: string; version: string; nonce: string; issuedAt: string; expirationTime: string };
export type Proof = { address: string; wallet: string; signedMessage: string; signature: string };

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

export function solanaWallets(): SolWallet[] {
  return (getWallets().get() as unknown as StdWallet[])
    .filter((w) => w.chains.some((c) => c.startsWith("solana:")) && w.features["standard:connect"] && (w.features["solana:signIn"] || w.features["solana:signMessage"]))
    .map((w) => ({ name: w.name, icon: w.icon, wallet: w }));
}

export function onWalletsChanged(cb: () => void): () => void {
  const api = getWallets();
  const off1 = api.on("register", cb);
  const off2 = api.on("unregister", cb);
  return () => {
    off1();
    off2();
  };
}

export async function connect(w: SolWallet): Promise<Account> {
  const r = (await w.wallet.features["standard:connect"].connect()) as { accounts: readonly Account[] };
  const acc = r.accounts.find((a) => a.chains.some((c) => c.startsWith("solana:"))) ?? r.accounts[0];
  if (!acc) throw new Error("no account");
  return acc;
}

export async function signProof(w: SolWallet, account: Account, c: Challenge): Promise<Proof> {
  const signIn = w.wallet.features["solana:signIn"];
  if (signIn) {
    const [out] = (await signIn.signIn({ ...c })) as { account: Account; signedMessage: Uint8Array; signature: Uint8Array }[];
    if (!out || out.account.address !== c.address) throw new Error("wrong account");
    return { address: c.address, wallet: w.name, signedMessage: b64(out.signedMessage), signature: b64(out.signature) };
  }
  const message = new TextEncoder().encode(siwsMessage(c));
  const [out] = (await w.wallet.features["solana:signMessage"].signMessage({ account, message })) as { signedMessage: Uint8Array; signature: Uint8Array }[];
  if (!out) throw new Error("not signed");
  return { address: c.address, wallet: w.name, signedMessage: b64(out.signedMessage ?? message), signature: b64(out.signature) };
}
