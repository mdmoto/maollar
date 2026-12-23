import type { Db } from "@maollar/core";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { displayRatesFetcher } from "../src/integrations/display-fx.js";
import { OPERATIONS } from "../src/operations/index.js";
import { testDb, testServices } from "./helpers.js";

describe("display exchange rates", () => {
  it("parses both sources and keeps only the currencies we show", async () => {
    const er = displayRatesFetcher({
      fetch: (async () => Response.json({ result: "success", time_last_update_unix: 1766448000, rates: { USD: 1, THB: 32.1, SAR: 3.75, XYZ: 9, EUR: 0 } })) as unknown as typeof fetch,
    });
    expect(await er()).toEqual({ rates: { USD: "1", THB: "32.1", SAR: "3.75" }, source: "exchangerate-api", at: "2025-12-23T00:00:00.000Z" });
    let url = "";
    const oer = displayRatesFetcher({
      oerAppId: "abc",
      fetch: (async (u: string) => ((url = u), Response.json({ timestamp: 1766448000, rates: { AED: 3.6725 } }))) as unknown as typeof fetch,
    });
    expect((await oer()).rates).toEqual({ USD: "1", AED: "3.6725" });
    expect(url).toContain("openexchangerates.org/api/latest.json?app_id=abc");
  });

  it("caches rates in the database and serves the old ones when the source is down", async () => {
    const db = (await testDb()) as unknown as Db;
    let calls = 0;
    let fail = false;
    const services = {
      ...testServices(),
      displayRates: async () => {
        calls++;
        if (fail) throw new Error("down");
        return { rates: { USD: "1", THB: "32.1" }, source: "exchangerate-api" as const, at: "2026-12-23T00:00:00.000Z" };
      },
    };
    const app = createApp({ version: "t", operations: OPERATIONS, db: () => db, services: () => services });
    const get = async () => (await (await app.request("/v1/fx.displayRates")).json()) as { rates: Record<string, string>; source: string };
    expect((await get()).rates).toEqual({ USD: "1", THB: "32.1" });
    await get();
    expect(calls).toBe(1);
    await db.query("UPDATE display_rates SET fetched_at = now() - interval '7 hours'");
    fail = true;
    expect(await get()).toMatchObject({ rates: { THB: "32.1" }, source: "exchangerate-api" });
    expect(calls).toBe(2);
  });
});
