import { describe, expect, it } from "vitest";
import {
  cachedQuoter,
  chargeableWeightKg,
  combineDims,
  deliveryChoices,
  packageDimsCm,
  PLATFORM_TRANSIT_DAYS,
  REFERENCE_ROUTE,
  routeTransitDays,
  shippingOptions,
  withReferenceRates,
  type CarrierQuoter,
  type ShippingRule,
} from "../src/index.js";

const rate = async () => ({ usdRate: "0.1381" });

describe("shipping cost", () => {
  it("reads dimensions in any unit, longest side first", () => {
    expect(
      packageDimsCm([
        { key: "schema:width", value: "120", unit: "MMT" },
        { key: "schema:height", value: "0.3", unit: "MTR" },
        { key: "schema:depth", value: "8", unit: "CMT" },
      ] as never),
    ).toEqual({ length: 30, width: 12, height: 8 });
    expect(packageDimsCm([{ key: "schema:width", value: "12", unit: "CMT" }] as never)).toBeNull();
  });

  it("charges the larger of actual and volumetric weight when the template asks for it", () => {
    // 40×30×20 = 24000 cm³ ÷ 6000 = 4 kg，比实重 1 kg 大
    expect(chargeableWeightKg("1", { length: 40, width: 30, height: 20 }, 6000)).toBe("4.000");
    expect(chargeableWeightKg("1", { length: 40, width: 30, height: 20 }, undefined)).toBe("1");
    expect(chargeableWeightKg("5", { length: 10, width: 10, height: 10 }, 6000)).toBe("5");
  });

  it("packs several items into one parcel by volume", () => {
    expect(combineDims([{ dims: { length: 20, width: 10, height: 5 }, qty: 4 }])).toEqual({ length: 20, width: 10, height: 20 });
  });

  it("uses volumetric weight in a supplier's own template", async () => {
    const rule: ShippingRule = { currency: "CNY", firstWeightKg: "0.5", firstPrice: "30", stepWeightKg: "0.5", stepPrice: "10", handlingDays: 1, transitDaysMin: 7, transitDaysMax: 12, volumetricDivisor: 6000 };
    const light = await shippingOptions(rule, { market: "US", weightKg: "0.4" }, { rate });
    const bulky = await shippingOptions(rule, { market: "US", weightKg: "0.4", dimsCm: { length: 30, width: 20, height: 20 } }, { rate });
    expect(light[0]!.cost).toBe("30.00000000");
    // 12000 ÷ 6000 = 2 kg：首重 30 + 3 个续重 × 10
    expect(bulky[0]!.cost).toBe("60.00000000");
  });

  it("falls back to reference rates when the live quote is missing or fails, and prefers the live quote", async () => {
    const platform = { mode: "platform", carrier: "4px", handlingDays: 2 } as const;
    const none = await shippingOptions(platform, { market: "US", weightKg: "0.8" }, { rate, carriers: withReferenceRates(null) });
    expect(none).toHaveLength(1);
    expect(none[0]).toMatchObject({ route: REFERENCE_ROUTE, currency: "CNY", cost: "107.00000000", etaDays: { min: 10, max: 17 } });

    const broken: CarrierQuoter = async () => {
      throw new Error("network");
    };
    const wrapped = withReferenceRates(broken);
    expect((await shippingOptions(platform, { market: "TH", weightKg: "0.3" }, { rate, carriers: wrapped }))[0]!.route).toBe(REFERENCE_ROUTE);
    expect(wrapped.status).toMatchObject({ live: true, lastError: "network", lastOkAt: null });

    const live: CarrierQuoter = async (req) => [{ route: "PX-STD", currency: "CNY", cost: req.dimsCm ? "50" : "40" }];
    const quoted = await shippingOptions(platform, { market: "US", weightKg: "0.8", dimsCm: { length: 10, width: 10, height: 10 } }, { rate, carriers: withReferenceRates(live) });
    expect(quoted[0]).toMatchObject({ route: "PX-STD", cost: "50.00000000" });
  });

  it("asks the carrier once per destination, weight and size", async () => {
    let calls = 0;
    const q = cachedQuoter(async () => (calls++, [{ route: "A", currency: "CNY", cost: "10" }]));
    const req = { carrier: "4px", country: "US", weightKg: "0.5" } as const;
    await q(req);
    await q(req);
    await q({ ...req, weightKg: "0.6" });
    expect(calls).toBe(2);
  });
});

describe("route transit days from the carrier", () => {
  it("reads 4PX's estimated_time", () => {
    expect(routeTransitDays({ estimated_time: "8-20" })).toEqual({ min: 8, max: 20 });
    expect(routeTransitDays({ estimated_time: "10" })).toEqual({ min: 10, max: 10 });
    expect(routeTransitDays({ estimated_time: " 3 ~ 10 " })).toEqual({ min: 3, max: 10 });
    expect(routeTransitDays({ estimated_time: "" })).toBeNull();
    expect(routeTransitDays({ estimated_time: "12-5" })).toBeNull();
    expect(routeTransitDays(undefined)).toBeNull();
  });

  it("uses each route's own days, plus the factory's handling days", async () => {
    const rule = { mode: "platform", carrier: "4px", handlingDays: 2 } as const;
    const carriers = async () => [
      { route: "SLOW", currency: "CNY" as const, cost: "54.46", info: { estimated_time: "8-20" } },
      { route: "FAST", currency: "CNY" as const, cost: "63.95", info: { estimated_time: "3-10" } },
      { route: "PLAIN", currency: "CNY" as const, cost: "70.00" },
    ];
    const opts = await shippingOptions(rule, { market: "US", weightKg: "0.35" }, { rate: async () => ({ usdRate: "0.1381" }), carriers });
    expect(opts.map((o) => [o.route, o.etaDays])).toEqual([
      ["SLOW", { min: 10, max: 22 }],
      ["FAST", { min: 5, max: 12 }],
      ["PLAIN", { min: 2 + PLATFORM_TRANSIT_DAYS.US.min, max: 2 + PLATFORM_TRANSIT_DAYS.US.max }],
    ]);
  });

  it("offers at most three routes, each dearer one faster, labelled economy / standard / express", () => {
    const q = (route: string, priceUsd: string, min: number, max: number) => ({ payee: "carrier:4px", route, currency: "CNY" as const, cost: "1", costUsd: "1", priceUsd, etaDays: { min, max } });
    const out = deliveryChoices([
      q("D", "12.00", 4, 8),
      q("A", "8.00", 10, 22),
      q("X", "9.00", 12, 25), // 更贵但更慢：去掉
      q("B", "8.30", 9, 14),
      q("C", "10.00", 6, 10),
      q("E", "20.00", 3, 5),
    ]);
    expect(out.map((o) => [o.route, o.tier])).toEqual([
      ["A", "economy"],
      ["B", "standard"], // 只贵 0.30 就快 8 天，比 C 划算
      ["E", "express"],
    ]);
    expect(deliveryChoices([q("ONLY", "5.00", 7, 9)]).map((o) => o.tier)).toEqual(["economy"]);
    // 预览环境的真实情况：只贵 0.30 美元就快 10 天的线路必须列出来，而不是贵 3 美元的
    const seattle = deliveryChoices([q("S5110", "7.75", 10, 22), q("S5067", "8.05", 9, 14), q("S5063", "10.75", 7, 11), q("S5046", "31.55", 5, 9)]);
    expect(seattle.map((o) => o.route)).toEqual(["S5110", "S5067", "S5046"]);
  });
});
