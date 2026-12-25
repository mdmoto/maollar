import { ApiError } from "../protocol/registry.js";
import type { OidcConfig } from "./oidc.js";

/** 身份认证配置；密钥类（pepper）用 wrangler secret 注入，不写进仓库 */
export type AuthConfig = {
  /** 通行密钥的 RP ID，例如 maollar.com */
  rpId: string;
  rpName: string;
  /** 允许的前端来源，例如 https://supplier.maollar.com */
  origins: string[];
  /** 管理员：邮箱 → 公开编号（编号会出现在公开日志的 actor 里，邮箱不会） */
  admins: Record<string, string>;
  /** 验证码哈希的额外密钥 */
  pepper: string;
  sessionDays: number;
  /** Google / Apple 登录的 Client ID（公开值）；为空则该方式未启用 */
  oidc: OidcConfig;
  /** 买家端的 OAuth 同意页地址，例如 https://maollar.com/authorize；为空则不开放 OAuth */
  consentUrl?: string;
  /**
   * 管理员必须用通行密钥登录（docs/07 B48）。邮箱验证码或 Google 登录只算第一步，之后只能用通行密钥确认或添加第一把通行密钥。
   * 只有后台网址在通行密钥的域名下（例如 admin.maollar.com）时才能打开，否则管理员会被锁在外面；部署脚本负责判断。
   */
  adminPasskeyRequired?: boolean;
};

/** "adam=adam@example.com,ops=ops@example.com" → { "adam@example.com": "adam", … } */
export function parseAdmins(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (text ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const [id, email] = pair.split("=");
    if (id && email) out[email.trim().toLowerCase()] = id.trim();
  }
  return out;
}

export interface Mailer {
  send(message: { to: string; subject: string; text: string }): Promise<void>;
}

/** 邮件服务未定（docs/05）：未配置时拒绝发送，登录只能用已注册的通行密钥 */
export const unconfiguredMailer: Mailer = {
  async send() {
    throw new ApiError(503, "MAILER_UNAVAILABLE", "e-mail sending is not configured yet");
  },
};
