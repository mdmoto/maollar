import { PGlite } from "@electric-sql/pglite";
import { commit, type Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import { verifyInclusion } from "@maollar/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { createApp } from "../src/app.js";
import { OPERATIONS } from "../src/operations/index.js";
import { defineOperation } from "../src/protocol/registry.js";
import { testServices } from "./helpers.js";

let db: PGlite & Db;

const echo = defineOperation({
  id: "test.echo",
  kind: "command",
  audience: ["public"],
  summary: { en: "Echo", zh: "回显" },
  input: z.object({ text: z.string() }),
  output: z.object({ text: z.string(), key: z.string() }),
  handler: async (input, ctx) => ({ text: input.text, key: ctx.idempotencyKey! }),
});
const secret = defineOperation({
  id: "test.secret",
  kind: "query",
  audience: ["admin"],
  summary: { en: "Admin only", zh: "仅管理员" },
  input: z.object({}),
  output: z.object({}),
  handler: async () => ({}),
});

const app = () =>
  createApp({
    version: "test",
    operations: [...OPERATIONS, echo, secret],
    db: () => db,
    services: ((s) => () => s)(testServices()),
    authenticate: async () => null,
  });
const get = async (path: string) => {
  const res = await app().request(path);
  return { status: res.status, body: (await res.json()) as any, headers: res.headers };
};
const rpc = async (body: unknown) => {
  const res = await app().request("/mcp", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  return { status: res.status, body: res.status === 202 ? null : ((await res.json()) as any) };
};

beforeAll(async () => {
  const pg = new PGlite();
  for (const s of loadMigrationStatements()) await pg.exec(s);
  db = pg as PGlite & Db;
  for (const [i, amount] of ["11.77", "20.00", "35.10"].entries()) {
    await commit(db, {
      streamType: "order",
      streamId: `o${i}`,
      expectedVersion: 0,
      type: "PaymentCaptured",
      public: { orderId: `o${i}`, buyerRef: "b1", provider: "stripe", amountUsd: amount, providerFeeUsd: "0.40", eligibleUsd: amount, payables: [{ supplierId: "s1", amountUsd: "10.00" }] },
      actor: { kind: "provider", id: "stripe" },
    });
  }
});

describe("REST", () => {
  it("serves health with an AGPL source link", async () => {
    const r = await get("/health");
    expect(r.body.status).toBe("ok");
    expect(r.headers.get("link")).toContain("github.com/mdmoto/maollar");
  });

  it("publishes the fee rules from live ledger state", async () => {
    const r = await get("/v1/rules.get?tiers=3");
    expect(r.status).toBe(200);
    expect(r.headers.get("maollar-version")).toBe("2026-12-03");
    expect(r.body).toMatchObject({ platformProfitBps: 0, operatingBudgetBps: 500, currentTier: 1, eligibleGmvUsd: "66.87000000" });
    expect(r.body.tiers.map((t: any) => [t.tier, t.toUsd, t.fundReserveBps, t.maocoinPerUsd])).toEqual([
      [1, "100000.00000000", 1000, "1000.00000000"],
      [2, "200000.00000000", 980, "1000.00000000"],
      [3, "300000.00000000", 960, "1000.00000000"],
    ]);
  });

  it("quotes zero-profit prices and rejects bad input with a stable code", async () => {
    const ok = await get("/v1/pricing.quote?costUsd=10&variableFeeBps=0");
    expect(ok.body).toMatchObject({ tier: 1, priceUsd: "11.77000000", platformProfitUsd: "0.00000000" });
    const bad = await get("/v1/pricing.quote?costUsd=ten&variableFeeBps=0");
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("INVALID_INPUT");
  });

  it("serves log entries and proofs that verify independently", async () => {
    const head = await get("/v1/log.head");
    expect(head.body).toEqual({ size: 3, signed: null });
    const entries = await get("/v1/log.entries?from=1&limit=1");
    expect(entries.body.entries).toHaveLength(1);
    expect(entries.body.entries[0].seq).toBe(1);
    const p = (await get("/v1/log.inclusionProof?seq=1&treeSize=3")).body;
    expect(p.leafHash).toBe(entries.body.entries[0].leafHash);
    expect(await verifyInclusion(p.leafHash, 1, 3, p.proof, p.rootHash)).toBe(true);
    expect((await get("/v1/log.inclusionProof?seq=1&treeSize=9")).status).toBe(400);
  });

  it("requires an Idempotency-Key for commands and authentication for private operations", async () => {
    const post = (headers: Record<string, string>) =>
      app().request("/v1/test.echo", { method: "POST", body: JSON.stringify({ text: "hi" }), headers: { "content-type": "application/json", ...headers } });
    const missing = await post({});
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as any).error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
    expect(await (await post({ "Idempotency-Key": "k1" })).json()).toEqual({ text: "hi", key: "k1" });
    const denied = await get("/v1/test.secret");
    expect(denied.status).toBe(401);
    expect(denied.body.error.code).toBe("UNAUTHENTICATED");
  });

  it("generates an OpenAPI 3.1 document from the registry", async () => {
    const doc = (await get("/v1/openapi.json")).body;
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.paths["/v1/log.inclusionProof"].get.operationId).toBe("log.inclusionProof");
    expect(doc.paths["/v1/log.inclusionProof"].get.parameters.map((p: any) => p.name)).toEqual(["seq", "treeSize"]);
    expect(doc.paths["/v1/test.echo"].post.parameters[0].name).toBe("Idempotency-Key");
    expect(doc.info.license.identifier).toBe("AGPL-3.0-only");
  });
});

describe("MCP", () => {
  it("initializes and lists one tool per operation", async () => {
    const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect(init.body.result.protocolVersion).toBe("2025-06-18");
    expect((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = list.body.result.tools as any[];
    expect(tools.map((t) => t.name)).toContain("pricing.quote");
    expect(tools.find((t) => t.name === "log.head").annotations.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "test.echo").inputSchema.required).toContain("idempotencyKey");
  });

  it("calls tools with structured output and reports errors as tool results", async () => {
    const ok = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "pricing.quote", arguments: { costUsd: "10", variableFeeBps: 0 } } });
    expect(ok.body.result.structuredContent.priceUsd).toBe("11.77000000");
    const bad = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "test.echo", arguments: { text: "x" } } });
    expect(bad.body.result.isError).toBe(true);
    expect(bad.body.result.structuredContent.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
    const unknown = await rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope" } });
    expect(unknown.body.error.code).toBe(-32602);
  });
});

describe("hardening", () => {
  it("sends security headers and refuses oversized request bodies", async () => {
    const r = await get("/v1/log.head");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
    expect(r.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    const big = await app().request("/mcp", { method: "POST", body: "x".repeat(1024 * 1024 + 10), headers: { "content-type": "application/json" } });
    expect(big.status).toBe(413);
  });
});
