import { describe, expect, it } from "vitest";
import { base58Decode, base58Encode, isSolanaAddress, parseSiwsMessage, siwsMessage } from "../src/index.js";

describe("solana helpers", () => {
  it("round-trips base58 including leading zeros", () => {
    const bytes = new Uint8Array([0, 0, 1, 2, 255, 128, 7]);
    expect(base58Decode(base58Encode(bytes))).toEqual(bytes);
    expect(base58Encode(new Uint8Array(32))).toBe("11111111111111111111111111111111");
    expect(isSolanaAddress("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb")).toBe(true);
    expect(isSolanaAddress("0OIl")).toBe(false);
  });

  it("writes and parses Sign-In With Solana messages", () => {
    const f = {
      domain: "maollar.com",
      address: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
      statement: "Receive MAO from MaoMall at this address.",
      uri: "https://maollar.com",
      version: "1",
      nonce: "abc123",
      issuedAt: "2026-12-03T00:00:00.000Z",
    };
    const text = siwsMessage(f);
    expect(text.split("\n")[0]).toBe("maollar.com wants you to sign in with your Solana account:");
    expect(parseSiwsMessage(text)).toEqual(f);
    expect(parseSiwsMessage(siwsMessage({ domain: f.domain, address: f.address, nonce: "n" }))).toEqual({ domain: f.domain, address: f.address, nonce: "n" });
    expect(parseSiwsMessage("hello")).toBeNull();
  });
});
