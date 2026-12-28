import { AccountRole, address, getProgramDerivedAddress, type Address, type Instruction, type TransactionSigner } from "@solana/kit";

/**
 * 链上程序 programs/maollar-protocol 的客户端编码（与 lib.rs 一一对应，不依赖 Anchor 客户端）。
 * 指令数据 = sha256("global:<指令名>") 前 8 字节 + Borsh 参数（整数小端，Pubkey 32 字节，[u8;32] 原样）。
 */
export const TOKEN_2022 = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
export const UPGRADEABLE_LOADER = address("BPFLoaderUpgradeab1e11111111111111111111111");

export const DISC = {
  initialize: [175, 175, 109, 31, 13, 152, 155, 237],
  report_sales: [1, 29, 50, 23, 56, 35, 3, 81],
  confirm_report: [101, 127, 230, 187, 210, 234, 190, 176],
  mint_next_tier: [23, 171, 255, 148, 201, 214, 245, 189],
  exchange: [47, 3, 27, 97, 215, 236, 219, 144],
  harvest_and_burn: [50, 126, 96, 213, 27, 37, 238, 3],
} as const;

/** 程序的错误码（Anchor 自定义错误从 6000 起，顺序与 lib.rs 的 MaollarError 一致） */
export const PROGRAM_ERRORS: Record<number, string> = {
  6007: "Unauthorized",
  6013: "NoPendingReport",
  6014: "ReportStillInDelay",
  6015: "TierSequenceMismatch",
  6016: "TierNotReached",
  6017: "ExchangePaused",
  6018: "ExchangeSequenceMismatch",
  6019: "ZeroAmount",
  6020: "ExchangeOverTxLimit",
  6021: "ExchangeOverWindowLimit",
  6022: "InvalidDestination",
  6023: "NoFeesToBurn",
};

export type ProgramAddresses = { program: Address; protocol: Address; distributionVault: Address; feeVault: Address };

export async function programAddresses(programId: string): Promise<ProgramAddresses> {
  const program = address(programId);
  const pda = async (seed: string) => (await getProgramDerivedAddress({ programAddress: program, seeds: [seed] }))[0];
  return { program, protocol: await pda("protocol"), distributionVault: await pda("distribution-vault"), feeVault: await pda("fee-vault") };
}

const u64 = (v: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
};
const i64 = (v: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigInt64(0, v, true);
  return b;
};
const concat = (...parts: (Uint8Array | readonly number[])[]) => Uint8Array.from(parts.flatMap((p) => [...p]));

export async function sha256(text: string) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

export function hexBytes(hex: string) {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("expected 32-byte hex");
  return Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16)));
}

const w = (a: Address) => ({ address: a, role: AccountRole.WRITABLE });
const r = (a: Address) => ({ address: a, role: AccountRole.READONLY });
const signerMeta = (s: TransactionSigner, writable = false) => ({ address: s.address, role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER, signer: s });

export function exchangeIx(a: ProgramAddresses, x: { exchanger: TransactionSigner; mint: Address; destination: Address; seq: bigint; amount: bigint; refHash: Uint8Array }): Instruction {
  return {
    programAddress: a.program,
    accounts: [w(a.protocol), signerMeta(x.exchanger), r(x.mint), w(a.distributionVault), w(x.destination), r(TOKEN_2022)],
    data: concat(DISC.exchange, u64(x.seq), u64(x.amount), x.refHash),
  };
}

export function reportIx(a: ProgramAddresses, x: { reporter: TransactionSigner; salesCents: bigint; logSize: bigint; logRoot: Uint8Array }): Instruction {
  return {
    programAddress: a.program,
    accounts: [w(a.protocol), signerMeta(x.reporter)],
    data: concat(DISC.report_sales, u64(x.salesCents), u64(x.logSize), x.logRoot),
  };
}

export function confirmReportIx(a: ProgramAddresses): Instruction {
  return { programAddress: a.program, accounts: [w(a.protocol)], data: Uint8Array.from(DISC.confirm_report) };
}

export function mintNextTierIx(a: ProgramAddresses, mint: Address, index: bigint): Instruction {
  return {
    programAddress: a.program,
    accounts: [w(a.protocol), w(mint), w(a.distributionVault), r(TOKEN_2022)],
    data: concat(DISC.mint_next_tier, u64(index)),
  };
}

export function harvestAndBurnIx(a: ProgramAddresses, mint: Address, sources: Address[]): Instruction {
  return {
    programAddress: a.program,
    accounts: [w(a.protocol), w(mint), w(a.feeVault), r(TOKEN_2022), ...sources.map(w)],
    data: Uint8Array.from(DISC.harvest_and_burn),
  };
}

export type InitParams = {
  admin: Address;
  reporter: Address;
  exchanger: Address;
  guardian: Address;
  reportDelaySecs: bigint;
  maxExchangePerTx: bigint;
  maxExchangePerWindow: bigint;
  windowSecs: bigint;
};

export async function initializeIx(a: ProgramAddresses, x: { upgradeAuthority: TransactionSigner; mint: Address; genesisTokenAccount: Address; params: InitParams }): Promise<Instruction> {
  const [programData] = await getProgramDerivedAddress({ programAddress: UPGRADEABLE_LOADER, seeds: [new Uint8Array(encodeAddress(a.program))] });
  const p = x.params;
  return {
    programAddress: a.program,
    accounts: [
      signerMeta(x.upgradeAuthority, true),
      r(a.program),
      r(programData),
      w(a.protocol),
      r(x.mint),
      r(x.genesisTokenAccount),
      w(a.distributionVault),
      w(a.feeVault),
      r(TOKEN_2022),
      r(SYSTEM_PROGRAM),
    ],
    data: concat(
      DISC.initialize,
      encodeAddress(p.admin),
      encodeAddress(p.reporter),
      encodeAddress(p.exchanger),
      encodeAddress(p.guardian),
      i64(p.reportDelaySecs),
      u64(p.maxExchangePerTx),
      u64(p.maxExchangePerWindow),
      i64(p.windowSecs),
    ),
  };
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function encodeAddress(a: Address): Uint8Array {
  let n = 0n;
  for (const c of a) n = n * 58n + BigInt(B58.indexOf(c));
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}
function decodeAddress(b: Uint8Array): Address {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const x of b) {
    if (x !== 0) break;
    s = "1" + s;
  }
  return address(s);
}

/** Protocol 账户（lib.rs `Protocol`，按字段顺序的偏移） */
export type ProtocolState = {
  admin: Address;
  reporter: Address;
  exchanger: Address;
  guardian: Address;
  mint: Address;
  distributionVault: Address;
  feeVault: Address;
  tiersMinted: bigint;
  confirmedSalesCents: bigint;
  confirmedLogSize: bigint;
  pendingSalesCents: bigint;
  pendingLogSize: bigint;
  pendingReportedAt: bigint;
  hasPendingReport: boolean;
  reportDelaySecs: bigint;
  exchangePaused: boolean;
  nextExchangeSeq: bigint;
  maxExchangePerTx: bigint;
  maxExchangePerWindow: bigint;
  windowSecs: bigint;
  windowStart: bigint;
  windowUsed: bigint;
  totalExchanged: bigint;
  totalBurned: bigint;
};

export function decodeProtocol(data: Uint8Array): ProtocolState {
  if (data.length < 486) throw new Error("protocol account too short");
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const key = (o: number) => decodeAddress(data.subarray(o, o + 32));
  const q = (o: number) => v.getBigUint64(o, true);
  const s = (o: number) => v.getBigInt64(o, true);
  return {
    admin: key(12),
    reporter: key(76),
    exchanger: key(108),
    guardian: key(140),
    mint: key(172),
    distributionVault: key(204),
    feeVault: key(236),
    tiersMinted: q(300),
    confirmedSalesCents: q(308),
    confirmedLogSize: q(316),
    pendingSalesCents: q(356),
    pendingLogSize: q(364),
    pendingReportedAt: s(404),
    hasPendingReport: data[412] === 1,
    reportDelaySecs: s(413),
    exchangePaused: data[421] === 1,
    nextExchangeSeq: q(422),
    maxExchangePerTx: q(430),
    maxExchangePerWindow: q(438),
    windowSecs: s(446),
    windowStart: s(454),
    windowUsed: q(462),
    totalExchanged: q(470),
    totalBurned: q(478),
  };
}

/** 档位门槛（美分），与 lib.rs `tier_threshold_usd_cents`、packages/shared/src/tiers.ts 一致 */
export function tierThresholdCents(index: bigint): bigint {
  if (index < 1n) throw new Error("tier index must be >= 1");
  if (index === 1n) return 1n;
  let [a, b] = [1n, 2n];
  if (index - 1n === 1n) return 100_000n * 100n;
  for (let i = 2n; i < index - 1n; i++) [a, b] = [b, a + b];
  return b * 100_000n * 100n;
}

/** 从交易错误里取出程序的自定义错误名（取不到返回 null） */
export function programErrorName(error: string): string | null {
  const m = /"Custom":\s*(\d+)|Custom\((\d+)\)/.exec(error);
  const code = m ? Number(m[1] ?? m[2]) : NaN;
  return PROGRAM_ERRORS[code] ?? null;
}

export { decodeAddress, encodeAddress };
