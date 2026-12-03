import type { Mailer } from "../auth/config.js";
import { ApiError } from "../protocol/registry.js";

/**
 * Cloudflare Email Service（负责人 2026-12-03 选定）。接口依据官方文档（2026-12-03 核对）：
 * wrangler 配置 send_email 绑定，调用 env.EMAIL.send({ to, from, subject, text, html })。
 * 注意：Workers 免费版只能发给账号里已验证的收件地址；给任意商家发验证码需要 Workers 付费版。
 */
export type SendEmailBinding = {
  send(message: { to: string; from: string | { email: string; name: string }; subject: string; text?: string; html?: string }): Promise<{ messageId: string }>;
};

export function cloudflareMailer(binding: SendEmailBinding, from: { email: string; name: string }): Mailer {
  return {
    async send(m) {
      try {
        await binding.send({ to: m.to, from, subject: m.subject, text: m.text });
      } catch (e) {
        const code = (e as { code?: string }).code ?? "unknown";
        throw new ApiError(502, "MAIL_SEND_FAILED", `e-mail could not be sent (${code})`);
      }
    },
  };
}
