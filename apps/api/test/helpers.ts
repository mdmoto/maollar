import { PGlite } from "@electric-sql/pglite";
import type { Db } from "@maollar/core";
import { loadMigrationStatements } from "@maollar/db/migrations";
import type { Mailer } from "../src/auth/config.js";
import { memoryStore } from "../src/files/store.js";
import type { Services } from "../src/protocol/registry.js";

export async function testDb() {
  const pg = new PGlite();
  for (const s of loadMigrationStatements()) await pg.exec(s);
  return pg as PGlite & Db;
}

export type Outbox = { to: string; subject: string; text: string }[];

export function testServices(
  outbox: Outbox = [],
  intake: Services["intake"] = { agentName: "test intake", agentKey: null, extractor: null },
  oidcFetch?: typeof fetch,
  stripe: Services["stripe"] = null,
  features: Services["features"] = { wallet: false },
): Services {
  const mailer: Mailer = { send: async (m) => void outbox.push(m) };
  return {
    mediaBaseUrl: "https://media.test",
    fx: async (c) => (c === "CNY" ? { usdRate: "0.13812345", source: "test", at: "2026-12-03T00:00:00.000Z" } : null),
    mailer,
    files: memoryStore(),
    stripe,
    features,
    carriers: null,
    intake,
    exchange: {
      network: "localnet",
      mint: "MaoTestMint1111111111111111111111111111111",
      reserveAddress: null,
      hotAddress: null,
      limits: { minimum: "1", perTx: "5000", perUserDay: "8000", platformDay: "100000" },
      addressChangeDays: 7,
      freezeUrl: "http://localhost:5174/freeze",
    },
    price: { enabled: false, fetch: async () => null },
    treeHead: { keyId: null, publicKey: null },
    auth: {
      rpId: "localhost",
      rpName: "Maollar test",
      origins: ["http://localhost:5173"],
      admins: { "adam@maollar.test": "adam" },
      pepper: "test-pepper",
      sessionDays: 30,
      consentUrl: "http://localhost:5174/authorize",
      oidc: { google: ["google-client.apps.googleusercontent.com"], apple: ["com.maollar.web"], ...(oidcFetch ? { fetch: oidcFetch } : {}) },
    },
  };
}
