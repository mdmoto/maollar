import { getMandate } from "@maollar/domain";
import type { OpContext } from "../protocol/registry.js";
import { antiPhishingLine } from "./security.js";

/**
 * 付款确认提醒（阶段 3：AI 授权额度与付款确认推送）。
 * AI 替买家下单后，立刻发邮件给买家本人：哪个 AI、多少钱、还没有扣款、去哪里付款或撤销授权。
 * 付款永远由买家本人在付款页完成。App 推送等有了 App 再加（docs/07 B58）。
 */
export function buyerOrigin(ctx: OpContext) {
  const u = ctx.services.auth.consentUrl ?? ctx.services.exchange.freezeUrl;
  return new URL(u).origin;
}

export async function noticeAgentOrder(ctx: OpContext, input: { buyerRef: string; mandateId: string; orderId: string; totalUsd: string }) {
  const db = ctx.db();
  const { rows } = await db.query<{ email: string; anti_phishing: string | null }>(
    `SELECT a.email, s.anti_phishing FROM accounts a LEFT JOIN buyer_security s ON s.buyer_ref = a.principal_id
      WHERE a.id = $1`,
    [`buyer:${input.buyerRef}`],
  );
  const to = rows[0];
  if (!to) return; // 只用 Google/Apple 登录、没有邮箱的买家：在订单页能看到
  const m = await getMandate(db, input.mandateId);
  const agent = m?.agentName ?? "Your AI assistant";
  const total = `$${Number(input.totalUsd).toFixed(2)}`;
  const origin = buyerOrigin(ctx);
  const left = m?.limits?.totalUsd ? `\nBudget for this assistant: $${m.limits.totalUsd}.` : "";
  await ctx.services.mailer.send({
    to: to.email,
    subject: `${agent} placed an order for you: ${total} / AI 助手替你下了一单`,
    text:
      antiPhishingLine(to.anti_phishing) +
      `${agent} placed order ${input.orderId} for ${total} (items and shipping) on your behalf. Nothing has been charged.${left}\n` +
      `To pay, open the order yourself: ${origin}/orders/${input.orderId}\n` +
      `If you didn't expect this, don't pay, and remove the assistant here: ${origin}/assistants\n\n` +
      `${agent} 替你下了订单 ${input.orderId}，共 ${total}（含运费），尚未扣款。\n` +
      `付款请自己打开订单：${origin}/orders/${input.orderId}\n` +
      `如果不是你预期的，请不要付款，并在这里撤销授权：${origin}/assistants\n\n` +
      "MaoMall never takes payment without you completing it on the payment page.\n猫楽商城不会在你没有亲自付款的情况下扣款。",
  });
}
