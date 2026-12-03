import { fromPostgresJs } from "@maollar/core";
import postgres from "postgres";
import { createApp } from "./app.js";
import { OPERATIONS } from "./operations/index.js";

type Env = { APP_VERSION: string; ENVIRONMENT: string; MEDIA_BASE_URL?: string; DB?: { connectionString: string } };

/** Cloudflare Workers 入口：数据库经 Hyperdrive 连接 Neon（wrangler.toml 中启用 DB 绑定） */
export default createApp({
  version: "1.0.0",
  operations: OPERATIONS,
  services: (env) => ({
    mediaBaseUrl: (env as Env).MEDIA_BASE_URL ?? "https://media.maollar.com",
    // 汇率来源待定（docs/05 待确认事项）；未配置前人民币报价会返回 FX_UNAVAILABLE
    fx: async () => null,
  }),
  // 身份认证尚未接入：只开放公开操作
  authenticate: async () => null,
  db(env) {
    const e = env as Env;
    if (!e.DB) throw new Error("DB binding (Hyperdrive) is not configured");
    return fromPostgresJs(postgres(e.DB.connectionString, { max: 5, fetch_types: false }) as never);
  },
});
