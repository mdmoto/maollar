import { fromPostgresJs } from "@maollar/core";
import postgres from "postgres";
import { createApp } from "./app.js";
import { parseAdmins, unconfiguredMailer } from "./auth/config.js";
import { OPERATIONS } from "./operations/index.js";

type Env = {
  APP_VERSION: string;
  ENVIRONMENT: string;
  MEDIA_BASE_URL?: string;
  RP_ID?: string;
  ORIGINS?: string;
  /** "adam=adam@example.com,…"，用 wrangler secret 设置 */
  ADMINS?: string;
  /** 验证码哈希密钥，用 wrangler secret 设置 */
  AUTH_PEPPER?: string;
  DB?: { connectionString: string };
};

/** Cloudflare Workers 入口：数据库经 Hyperdrive 连接 Neon（wrangler.toml 中启用 DB 绑定） */
export default createApp({
  version: "1.0.0",
  operations: OPERATIONS,
  services: (env) => {
    const e = env as Env;
    if (!e.AUTH_PEPPER) throw new Error("AUTH_PEPPER secret is not set");
    return {
      mediaBaseUrl: e.MEDIA_BASE_URL ?? "https://media.maollar.com",
      // 汇率来源待定（docs/05 待确认事项）；未配置前人民币报价会返回 FX_UNAVAILABLE
      fx: async () => null,
      // 邮件服务待定（docs/05）；未配置前验证码登录返回 MAILER_UNAVAILABLE
      mailer: unconfiguredMailer,
      auth: {
        rpId: e.RP_ID ?? "maollar.com",
        rpName: "Maollar",
        origins: (e.ORIGINS ?? "https://maollar.com").split(",").map((s) => s.trim()),
        admins: parseAdmins(e.ADMINS),
        pepper: e.AUTH_PEPPER,
        sessionDays: 30,
      },
    };
  },
  db(env) {
    const e = env as Env;
    if (!e.DB) throw new Error("DB binding (Hyperdrive) is not configured");
    return fromPostgresJs(postgres(e.DB.connectionString, { max: 5, fetch_types: false }) as never);
  },
});
