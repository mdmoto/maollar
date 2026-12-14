/**
 * 给预览环境写入示例目录（和本地开发同一套：四家商家、六个在售商品）。
 *
 * 预览环境还没有发信服务，示例账号收不到验证码。所以登录这一步在本进程里做：
 * 用和预览接口相同的数据库、相同的 AUTH_PEPPER 签发登录令牌（令牌只存在内存里，不打印、不落盘），
 * 其余所有操作（上传图片、建商品、审核）都通过公网调用已部署的预览接口，和真实商家走同一条路径。
 *
 *   API_URL=https://… DATABASE_URL=postgres://… AUTH_PEPPER=… ADMINS="…" pnpm --filter @maollar/api exec tsx scripts/seed-preview.ts
 *
 * 只在预览环境运行；目录已有商品时直接退出，不会重复写入。
 */
import { fromPostgresJs, POSTGRES_JS_OPTIONS } from "@maollar/core";
import postgres from "postgres";
import { createApp } from "../src/app.js";
import { parseAdmins } from "../src/auth/config.js";
import { memoryStore } from "../src/files/store.js";
import { OPERATIONS } from "../src/operations/index.js";
import type { Services } from "../src/protocol/registry.js";
import { seedCatalog } from "./dev-seed.js";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};
const API_URL = need("API_URL").replace(/\/$/, "");
const sql = postgres(need("DATABASE_URL"), { ...POSTGRES_JS_OPTIONS, max: 2 });
const db = fromPostgresJs(sql as never);

const { rows } = await db.query<{ n: string }>("SELECT count(*)::text AS n FROM events WHERE type = 'ProductApproved'");
if (Number(rows[0]?.n ?? 0) > 0) {
  console.log(`catalog already has ${rows[0]!.n} approved products; nothing to seed`);
  await sql.end();
  process.exit(0);
}

const codes = new Map<string, string>();
const services: Services = {
  mediaBaseUrl: `${API_URL}/media`,
  fx: async () => null,
  mailer: {
    async send(m) {
      const code = (/code is (\d{6})/.exec(m.text) ?? /(\d{6})/.exec(m.text))?.[1];
      if (code) codes.set(m.to.toLowerCase(), code);
    },
  },
  files: memoryStore(),
  carriers: null,
  features: { wallet: false },
  stripe: null,
  intake: { agentName: "seed", agentKey: null, extractor: null },
  exchange: { network: null, mint: null, reserveAddress: null, hotAddress: null, limits: { minimum: "1", perTx: "1", perUserDay: "1", platformDay: "1" }, addressChangeDays: 7, freezeUrl: `${API_URL}/freeze` },
  treeHead: { keyId: null, publicKey: null },
  price: { enabled: false, fetch: async () => null },
  auth: {
    rpId: "localhost",
    rpName: "seed",
    origins: [],
    admins: parseAdmins(need("ADMINS")),
    pepper: need("AUTH_PEPPER"),
    sessionDays: 1,
    oidc: { google: [], apple: [] },
    consentUrl: `${API_URL}/authorize`,
  },
};
const local = createApp({ version: "seed", operations: OPERATIONS, services: () => services, db: () => db });

/** 登录相关的两步在本进程里完成，其余请求发给预览接口 */
const LOCAL = new Set(["/v1/auth.requestCode", "/v1/auth.verifyCode"]);
const app = {
  async request(input: string, init?: RequestInit) {
    const path = input.split("?")[0]!;
    if (LOCAL.has(path)) return local.request(input, init);
    return fetch(`${API_URL}${input}`, init);
  },
};

const n = await seedCatalog(app, (email) => codes.get(email.toLowerCase()));
console.log(`seeded ${n} approved products into the preview catalog`);
await sql.end();
