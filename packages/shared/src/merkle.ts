/**
 * Merkle 透明日志，哈希规则与证书透明日志相同（RFC 6962 / RFC 9162）：
 *   叶子 = sha256(0x00 ‖ 数据)，节点 = sha256(0x01 ‖ 左 ‖ 右)，空树 = sha256("")。
 * 提供树根、包含证明、一致性证明的生成与验证；验证函数不依赖本系统，任何人都能独立运行。
 * 所有哈希以小写十六进制字符串表示。
 */

const enc = new TextEncoder();

function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]*$/.test(hex) || hex.length % 2) throw new Error("invalid hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256(...parts: Uint8Array[]): Promise<string> {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    buf.set(p, offset);
    offset += p.length;
  }
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", buf)));
}

export const leafHash = (data: string | Uint8Array) =>
  sha256(new Uint8Array([0]), typeof data === "string" ? enc.encode(data) : data);

export const nodeHash = (left: string, right: string) => sha256(new Uint8Array([1]), hexToBytes(left), hexToBytes(right));

export const emptyRoot = () => sha256();

/** 小于 n 的最大 2 的幂（n > 1）。 */
function splitPoint(n: number): number {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

/** 由叶子哈希计算树根。 */
export async function merkleRoot(leaves: readonly string[]): Promise<string> {
  if (leaves.length === 0) return emptyRoot();
  if (leaves.length === 1) return leaves[0]!;
  const k = splitPoint(leaves.length);
  return nodeHash(await merkleRoot(leaves.slice(0, k)), await merkleRoot(leaves.slice(k)));
}

/** 包含证明：第 index 片叶子在前 leaves.length 片叶子组成的树中。 */
export async function inclusionProof(leaves: readonly string[], index: number): Promise<string[]> {
  const n = leaves.length;
  if (!Number.isInteger(index) || index < 0 || index >= n) throw new Error("index out of range");
  if (n === 1) return [];
  const k = splitPoint(n);
  if (index < k) return [...(await inclusionProof(leaves.slice(0, k), index)), await merkleRoot(leaves.slice(k))];
  return [...(await inclusionProof(leaves.slice(k), index - k)), await merkleRoot(leaves.slice(0, k))];
}

async function subproof(m: number, leaves: readonly string[], complete: boolean): Promise<string[]> {
  const n = leaves.length;
  if (m === n) return complete ? [] : [await merkleRoot(leaves)];
  const k = splitPoint(n);
  if (m <= k) return [...(await subproof(m, leaves.slice(0, k), complete)), await merkleRoot(leaves.slice(k))];
  return [...(await subproof(m - k, leaves.slice(k), false)), await merkleRoot(leaves.slice(0, k))];
}

/** 一致性证明：前 oldSize 片叶子的树是当前树的前缀（历史未被改写）。 */
export async function consistencyProof(leaves: readonly string[], oldSize: number): Promise<string[]> {
  if (!Number.isInteger(oldSize) || oldSize < 0 || oldSize > leaves.length) throw new Error("size out of range");
  if (oldSize === 0 || oldSize === leaves.length) return [];
  return subproof(oldSize, leaves, true);
}

const lsb = (x: number) => (x & 1) === 1;

/** 验证包含证明（RFC 9162 §2.1.3.2）。 */
export async function verifyInclusion(
  leaf: string,
  index: number,
  treeSize: number,
  proof: readonly string[],
  root: string,
): Promise<boolean> {
  if (index < 0 || index >= treeSize) return false;
  let fn = index;
  let sn = treeSize - 1;
  let r = leaf;
  for (const p of proof) {
    if (sn === 0) return false;
    if (lsb(fn) || fn === sn) {
      r = await nodeHash(p, r);
      if (!lsb(fn)) {
        do {
          fn >>= 1;
          sn >>= 1;
        } while (!lsb(fn) && fn !== 0);
      }
    } else {
      r = await nodeHash(r, p);
    }
    fn >>= 1;
    sn >>= 1;
  }
  return sn === 0 && r === root;
}

/** 验证一致性证明（RFC 9162 §2.1.4.2）。 */
export async function verifyConsistency(
  oldSize: number,
  newSize: number,
  oldRoot: string,
  newRoot: string,
  proof: readonly string[],
): Promise<boolean> {
  if (oldSize < 0 || oldSize > newSize) return false;
  if (oldSize === newSize) return proof.length === 0 && oldRoot === newRoot;
  if (oldSize === 0) return proof.length === 0;
  if (proof.length === 0) return false;
  const path = (oldSize & (oldSize - 1)) === 0 ? [oldRoot, ...proof] : [...proof];
  let fn = oldSize - 1;
  let sn = newSize - 1;
  while (lsb(fn)) {
    fn >>= 1;
    sn >>= 1;
  }
  let fr = path[0]!;
  let sr = path[0]!;
  for (const c of path.slice(1)) {
    if (sn === 0) return false;
    if (lsb(fn) || fn === sn) {
      fr = await nodeHash(c, fr);
      sr = await nodeHash(c, sr);
      if (!lsb(fn)) {
        do {
          fn >>= 1;
          sn >>= 1;
        } while (!lsb(fn) && fn !== 0);
      }
    } else {
      sr = await nodeHash(sr, c);
    }
    fn >>= 1;
    sn >>= 1;
  }
  return fr === oldRoot && sr === newRoot && sn === 0;
}
