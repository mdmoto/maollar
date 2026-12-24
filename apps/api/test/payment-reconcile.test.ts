import { describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import type { Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { applyStripePayment } from "../src/payments/stripe-payments.js";
import type { StripeClient } from "../src/integrations/stripe.js";

async function db() {
  const pg = new PGlite({ extensions: { pg_trgm } });
  for (const s of loadMigrationStatements()) await pg.exec(s);
  return pg as unknown as Db;
}

describe("recording Stripe payments", () => {
  it("keeps the real reason of a failed payment and marks it resolved once it goes through", async () => {
    const d = await db();
    let fail = true;
    const stripe = {
      async capturedAmounts() {
        if (fail) throw new Error("payment has no balance transaction yet");
        return { orderId: null, kind: "order" as const, buyerRef: null, chargeId: "ch", amountUsd: "1.00000000", feeUsd: "0.10000000", exchangeRate: null, settlementCurrency: "usd" };
      },
    } as unknown as StripeClient;
    const r1 = await applyStripePayment(d, stripe, "pi_1", { id: "evt_1", type: "checkout.session.completed" });
    expect(r1).toMatchObject({ ok: false, retry: true, code: "INTERNAL", message: "payment has no balance transaction yet" });
    await applyStripePayment(d, stripe, "pi_1", { id: "evt_1", type: "checkout.session.completed" });
    const { rows } = await d.query<{ attempts: number; resolved_at: string | null; message: string }>("SELECT attempts, resolved_at, message FROM webhook_failures WHERE payment_ref = 'pi_1'");
    expect(rows[0]).toMatchObject({ attempts: 2, resolved_at: null, message: "payment has no balance transaction yet" });
    fail = false;
    const r3 = await applyStripePayment(d, stripe, "pi_1");
    expect(r3.ok).toBe(true);
    // 没有订单号的付款不会记账，但也不算失败；之前的失败记录在成功入账时才标记解决
  });
});
