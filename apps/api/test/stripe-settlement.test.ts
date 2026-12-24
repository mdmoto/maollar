import { describe, expect, it } from "vitest";
import { stripeClient } from "../src/integrations/stripe.js";

function client(pi: unknown) {
  const fetch = (async () => Response.json(pi)) as unknown as typeof globalThis.fetch;
  return stripeClient({ secretKey: "sk_test", webhookSecret: "whsec", successUrl: "https://s/{orderId}", cancelUrl: "https://c/{orderId}", fetch });
}

describe("Stripe captured amounts", () => {
  it("waits for a balance transaction that is still being created", async () => {
    let calls = 0;
    const fetch = (async () => {
      calls++;
      const bt = calls < 3 ? null : { amount: 19500, fee: 836, currency: "hkd", exchange_rate: 7.8 };
      return Response.json({ id: "pi", currency: "usd", amount_received: 2500, metadata: { orderId: "ord_3" }, latest_charge: { id: "ch", balance_transaction: bt } });
    }) as unknown as typeof globalThis.fetch;
    const waits: number[] = [];
    const c = stripeClient({ secretKey: "sk_test", webhookSecret: "whsec", successUrl: "https://s/{orderId}", cancelUrl: "https://c/{orderId}", fetch, sleep: async (ms) => void waits.push(ms) });
    const r = await c.capturedAmounts("pi");
    expect(r).toMatchObject({ orderId: "ord_3", amountUsd: "25.00000000", feeUsd: "1.07000000" });
    expect(calls).toBe(3);
    expect(waits).toEqual([1000, 2000]);
  });

  it("reads USD settlement as is", async () => {
    const r = await client({ id: "pi", currency: "usd", amount_received: 2500, metadata: { orderId: "ord_1" }, latest_charge: { id: "ch", balance_transaction: { amount: 2500, fee: 103, currency: "usd", exchange_rate: null } } }).capturedAmounts("pi");
    expect(r).toMatchObject({ orderId: "ord_1", amountUsd: "25.00000000", feeUsd: "1.03000000" });
  });

  it("converts a Hong Kong dollar settlement back to what the buyer paid in USD", async () => {
    // 买家付 25.00 美元；香港账号按 7.8 结算成 195.00 港币，手续费 8.36 港币（约 1.07 美元）
    const r = await client({ id: "pi", currency: "usd", amount_received: 2500, metadata: { orderId: "ord_2" }, latest_charge: { id: "ch", balance_transaction: { amount: 19500, fee: 836, currency: "hkd", exchange_rate: 7.8 } } }).capturedAmounts("pi");
    expect(r).toMatchObject({ amountUsd: "25.00000000", feeUsd: "1.07000000", settlementCurrency: "hkd" });
  });
});
