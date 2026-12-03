import { fromPostgresJs } from "@maollar/core";
import postgres from "postgres";
import { createApp } from "./app.js";
import { OPERATIONS } from "./operations/index.js";

type Env = { APP_VERSION: string; ENVIRONMENT: string; DB?: { connectionString: string } };

/** Cloudflare Workers 入口：数据库经 Hyperdrive 连接 Neon（wrangler.toml 中启用 DB 绑定） */
export default createApp({
  version: "1.0.0",
  operations: OPERATIONS,
  db(env) {
    const e = env as Env;
    if (!e.DB) throw new Error("DB binding (Hyperdrive) is not configured");
    return fromPostgresJs(postgres(e.DB.connectionString, { max: 5, fetch_types: false }) as never);
  },
});
