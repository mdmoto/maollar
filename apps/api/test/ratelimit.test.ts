import type { Actor, Db } from "@maollar/core";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { OPERATIONS } from "../src/operations/index.js";
import { limitsFor, type RateLimiter } from "../src/ratelimit.js";
import { testDb, testServices } from "./helpers.js";

/** 模拟 Cloudflare 的限流绑定：每个键最多 n 次 */
function fake(n: number): RateLimiter & { seen: string[] } {
  const counts = new Map<string, number>();
  const seen: string[] = [];
  return {
    seen,
    async limit({ key }) {
      seen.push(key);
      const c = (counts.get(key) ?? 0) + 1;
      counts.set(key, c);
      return { success: c <= n };
    },
  };
}

let db: Db;
beforeAll(async () => {
  db = (await testDb()) as unknown as Db;
});

const app = createApp({
  version: "test",
  operations: OPERATIONS,
  db: () => db,
  services: ((s) => () => s)(testServices()),
  authenticate: async (req) => {
    const h = req.headers.get("x-test-actor");
    return h ? { actor: JSON.parse(h) as Actor, scopes: null, session: null } : null;
  },
});

describe("rate limits", () => {
  it("picks the right buckets", () => {
    expect(limitsFor("/v1/auth.requestCode", "1.2.3.4", null)).toEqual([["RL_AUTH", "ip:1.2.3.4"], ["RL_ANON", "ip:1.2.3.4"]]);
    // Google 登录、通行密钥登录同样按登录类严格限流
    for (const op of ["auth.oauthNonce", "auth.oauthLogin", "auth.passkeyLoginOptions", "auth.passkeyLogin"]) {
      expect(limitsFor(`/v1/${op}`, "1.2.3.4", null)[0]).toEqual(["RL_AUTH", "ip:1.2.3.4"]);
    }
    expect(limitsFor("/v1/catalog.suggest", "1.2.3.4", "buyer:b1")).toEqual([["RL_SEARCH", "ip:1.2.3.4"], ["RL_USER", "acct:buyer:b1"]]);
    expect(limitsFor("/media/abc", "1.2.3.4", null)).toEqual([]);
    expect(limitsFor("/v1/catalog.search", undefined, null)).toEqual([]);
  });

  it("answers 429 once an IP is over the limit and counts signed-in callers by account", async () => {
    const env = { RL_SEARCH: fake(2), RL_ANON: fake(100), RL_USER: fake(100), RL_AUTH: fake(1) };
    const search = (ip: string, headers: Record<string, string> = {}) =>
      app.request("/v1/catalog.search?q=cup", { headers: { "cf-connecting-ip": ip, ...headers } }, env);
    expect((await search("9.9.9.9")).status).toBe(200);
    expect((await search("9.9.9.9")).status).toBe(200);
    const blocked = await search("9.9.9.9");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("60");
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("RATE_LIMITED");
    expect((await search("8.8.8.8")).status).toBe(200);

    await search("7.7.7.7", { "x-test-actor": JSON.stringify({ kind: "buyer", id: "b1" }) });
    expect(env.RL_USER.seen).toEqual(["acct:buyer:b1"]);

    const code = () => app.request("/v1/auth.requestCode", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "5.5.5.5" }, body: JSON.stringify({ email: "a@b.example" }) }, env);
    expect((await code()).status).not.toBe(429);
    expect((await code()).status).toBe(429);
  });
});
