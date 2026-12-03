import { describe, expect, it } from "vitest";
import {
  applyBps,
  canonicalJson,
  chainHash,
  computeZeroProfitPrice,
  convertToUsd,
  formatAmount,
  fundRateBps,
  GENESIS_HASH,
  parseAmount,
} from "../src/index.js";

describe("money", () => {
  it("parses and formats fixed-point amounts without floats", () => {
    expect(formatAmount(parseAmount("0.1"))).toBe("0.10000000");
    expect(formatAmount(parseAmount("-12.5"))).toBe("-12.50000000");
    expect(() => parseAmount("1.123456789")).toThrow();
    expect(() => parseAmount("1e5")).toThrow();
  });

  it("reproduces the 0.9 production allocation for a 0.36938534 USD capture", () => {
    const capture = parseAmount("0.36938534");
    expect(formatAmount(applyBps(capture, fundRateBps(1)))).toBe("0.03693853");
    expect(formatAmount(applyBps(capture, 500))).toBe("0.01846927");
  });
});

describe("fund rate tiers", () => {
  it("starts at 10%, drops 0.2% per tier, floors at 0.8%", () => {
    expect(fundRateBps(1)).toBe(1000);
    expect(fundRateBps(2)).toBe(980);
    expect(fundRateBps(46)).toBe(100);
    expect(fundRateBps(47)).toBe(80);
    expect(fundRateBps(500)).toBe(80);
    expect(() => fundRateBps(0)).toThrow();
  });
});

describe("hash chain", () => {
  it("is independent of key order", () => {
    expect(canonicalJson({ b: "1", a: { d: 2, c: [1, "x"] } })).toBe('{"a":{"c":[1,"x"],"d":2},"b":"1"}');
  });

  it("changes when any field or the previous hash changes", async () => {
    const h1 = await chainHash(GENESIS_HASH, { price: "1.00" });
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(await chainHash(GENESIS_HASH, { price: "1.00" })).toBe(h1);
    expect(await chainHash(GENESIS_HASH, { price: "1.01" })).not.toBe(h1);
    expect(await chainHash(h1, { price: "1.00" })).not.toBe(h1);
  });

  it("rejects non-integer numbers so amounts stay as strings", () => {
    expect(() => canonicalJson({ amount: 1.5 })).toThrow();
  });
});

describe("zero-profit pricing", () => {
  it("covers cost, fees, fund and operating budget with zero platform profit", () => {
    const b = computeZeroProfitPrice({
      costUsd: "10",
      fixedFeesUsd: "0",
      variableFeeBps: 0,
      fundRateBps: 1000,
      operatingRateBps: 500,
    });
    // 10 / 0.85 = 11.7647… → 11.77
    expect(b.priceUsd).toBe("11.77000000");
    expect(b.fundReserveUsd).toBe("1.17700000");
    expect(b.platformProfitUsd).toBe("0.00000000");
    const parts = [b.costUsd, b.fixedFeesUsd, b.variableFeesUsd, b.fundReserveUsd, b.operatingBudgetUsd].map(parseAmount);
    expect(formatAmount(parts.reduce((a, c) => a + c, 0n))).toBe(b.priceUsd);
    expect(parseAmount(b.operatingBudgetUsd)).toBeGreaterThanOrEqual(applyBps(parseAmount(b.priceUsd), 500));
  });

  it("includes fixed and variable fees", () => {
    const b = computeZeroProfitPrice({
      costUsd: "5.5",
      fixedFeesUsd: "0.30",
      variableFeeBps: 290,
      fundRateBps: 1000,
      operatingRateBps: 500,
    });
    // (5.8) / (1 - 0.179) = 7.0645… → 7.07
    expect(b.priceUsd).toBe("7.07000000");
    expect(b.variableFeesUsd).toBe("0.20503000");
  });

  it("refuses impossible inputs", () => {
    expect(() => computeZeroProfitPrice({ costUsd: "0", fixedFeesUsd: "0", variableFeeBps: 0, fundRateBps: 1000, operatingRateBps: 500 })).toThrow();
    expect(() => computeZeroProfitPrice({ costUsd: "1", fixedFeesUsd: "0", variableFeeBps: 9000, fundRateBps: 1000, operatingRateBps: 0 })).toThrow();
  });
});

describe("fx conversion", () => {
  it("multiplies with 8-decimal rounding", () => {
    expect(convertToUsd("72.50", "0.13812345")).toBe("10.01395013");
    expect(() => convertToUsd("1", "0")).toThrow();
  });
});

import { allocateFund, applyReversal, tierAt, tierUpperBound } from "../src/tiers.js";

describe("tiers match the final spreadsheet", () => {
  it("uses boundaries 0,1,2,3,5,8,13 (x100k USD)", () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => formatAmount(tierUpperBound(n)))).toEqual(
      ["100000.00000000", "200000.00000000", "300000.00000000", "500000.00000000", "800000.00000000", "1300000.00000000"],
    );
    expect(tierAt(0n)).toBe(1);
    expect(tierAt(parseAmount("99999.99"))).toBe(1);
    expect(tierAt(parseAmount("100000"))).toBe(2);
    expect(tierAt(parseAmount("450000"))).toBe(4);
  });

  it("reproduces the spreadsheet fund totals at milestones 1-5", () => {
    // 表中猫刀基金金额（x100k）：0.1, 0.198, 0.294, 0.482, 0.758
    const r = allocateFund("0", "0", "800000");
    expect(r.fundUsd).toBe("75800.00000000");
    expect(r.segments.map((s) => s.tierIndex)).toEqual([1, 2, 3, 4, 5]);
    expect(r.tiersReached).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("splits a capture that crosses a boundary", () => {
    const r = allocateFund("99990", "0", "20");
    expect(r.segments).toEqual([
      { tierIndex: 1, amountUsd: "10.00000000", fundUsd: "1.00000000" },
      { tierIndex: 2, amountUsd: "10.00000000", fundUsd: "0.98000000" },
    ]);
    expect(r.tiersReached).toEqual([2]);
    expect(r.newProgressUsd).toBe("100010.00000000");
  });

  it("fills the refund deficit before advancing progress", () => {
    expect(applyReversal("0", "5").newDeficitUsd).toBe("5.00000000");
    const r = allocateFund("50", "5", "8");
    expect(r.newDeficitUsd).toBe("0.00000000");
    expect(r.newProgressUsd).toBe("53.00000000");
    expect(r.tiersReached).toEqual([]);
  });

  it("triggers tier 1 on the first sale only", () => {
    expect(allocateFund("0", "0", "1").tiersReached).toEqual([1]);
    expect(allocateFund("1", "0", "1").tiersReached).toEqual([]);
  });
});
