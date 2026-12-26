import { settleable } from "@maollar/domain";
import type { Db } from "@maollar/core";
import { formatAmount } from "@maollar/shared";
import type { Notify } from "./stripe-payments.js";

/** 每周结算日（负责人 2026-12-26 定：每周结算一次）；0 = 周日，1 = 周一，按 UTC */
export const SETTLEMENT_WEEKDAY = 1;

/**
 * 每周结算提醒：列出每个商家、物流商现在可付的金额（已确认收货、过了 15 天售后期、没有未结束售后申请的订单），
 * 发给管理员。付款仍在线下完成，付完到后台「应付结算」登记（docs/07 A3、B49）。
 */
export async function weeklySettlementDigest(db: Db, notify: Notify, now: Date = new Date()) {
  const { rows } = await db.query<{ code: string }>(
    "SELECT code FROM ledger_accounts WHERE code LIKE '%:supplier:%:payable' OR code LIKE '%:carrier:%:payable' ORDER BY code",
  );
  const ids = rows.map((r) => r.code.split(":")[2]!);
  const { rows: names } = await db.query<{ id: string; company_name: string | null }>("SELECT id, company_name FROM suppliers_view WHERE id = ANY($1)", [ids]);
  const nameOf = new Map(names.map((n) => [n.id, n.company_name]));
  const lines: string[] = [];
  for (const r of rows) {
    const [asset, kind, party] = r.code.split(":");
    const s = await settleable(db as never, r.code, now);
    if (s.payable <= 0n) continue;
    const who = kind === "carrier" ? `物流商 ${party!.toUpperCase()}` : (nameOf.get(party!) ?? party!);
    const held = s.held > 0n ? `（另有 ${formatAmount(s.held)} 未到结算条件）` : "";
    lines.push(`- ${who}：${asset} ${formatAmount(s.payable)}${held}`);
  }
  const total = lines.length;
  if (!total) return { parties: 0 };
  await notify(
    `猫楽商城：本周可结算 ${total} 笔`,
    [
      `本周（${now.toISOString().slice(0, 10)}）可以结算的应付：`,
      ...lines,
      "",
      "只含已确认收货、过了 15 天售后期、没有未结束售后申请的订单。",
      "请在银行或 Airwallex 付款后，到后台「应付结算」逐笔登记（https://admin.maollar.com/payables）。",
    ].join("\n"),
  );
  return { parties: total };
}
