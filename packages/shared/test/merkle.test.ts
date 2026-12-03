import { describe, expect, it } from "vitest";
import {
  consistencyProof,
  emptyRoot,
  inclusionProof,
  leafHash,
  merkleRoot,
  nodeHash,
  verifyConsistency,
  verifyInclusion,
} from "../src/merkle.js";

async function leaves(n: number) {
  return Promise.all(Array.from({ length: n }, (_, i) => leafHash(`event-${i}`)));
}

describe("merkle log (RFC 6962)", () => {
  it("matches the RFC 6962 empty-tree and single-leaf definitions", async () => {
    expect(await emptyRoot()).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    // leaf of the empty string = sha256(0x00)
    expect(await leafHash("")).toBe("6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d");
    const [a] = await leaves(1);
    expect(await merkleRoot([a!])).toBe(a);
  });

  it("builds the tree with the largest-power-of-two split", async () => {
    const [a, b, c] = await leaves(3);
    expect(await merkleRoot([a!, b!, c!])).toBe(await nodeHash(await nodeHash(a!, b!), c!));
  });

  it("verifies every inclusion proof for trees of size 1..33 and rejects tampering", async () => {
    for (let n = 1; n <= 33; n++) {
      const ls = await leaves(n);
      const root = await merkleRoot(ls);
      for (let i = 0; i < n; i++) {
        const proof = await inclusionProof(ls, i);
        expect(await verifyInclusion(ls[i]!, i, n, proof, root)).toBe(true);
        if (n > 1) {
          expect(await verifyInclusion(ls[(i + 1) % n]!, i, n, proof, root)).toBe(false);
          expect(await verifyInclusion(ls[i]!, i, n, proof, ls[0]!)).toBe(false);
        }
      }
    }
  });

  it("verifies every consistency proof for sizes up to 33 and rejects a rewritten history", async () => {
    const all = await leaves(33);
    for (let n = 1; n <= 33; n++) {
      const newRoot = await merkleRoot(all.slice(0, n));
      for (let m = 1; m <= n; m++) {
        const oldRoot = await merkleRoot(all.slice(0, m));
        const proof = await consistencyProof(all.slice(0, n), m);
        expect(await verifyConsistency(m, n, oldRoot, newRoot, proof)).toBe(true);
        if (m < n) {
          const forged = [...all.slice(0, m - 1), await leafHash("forged"), ...all.slice(m, n)];
          expect(await verifyConsistency(m, n, oldRoot, await merkleRoot(forged), proof)).toBe(false);
        }
      }
    }
  });
});
