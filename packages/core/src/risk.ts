import { formatAmount, parseAmount, type Amount } from "@maollar/shared";
import { z } from "zod";
import type { Sql } from "./sql.js";

/**
 * 商城风控（docs/06 §12）：规则公开、自动执行、对所有人一致；处罚记入公开日志；
 * 只约束商城内的行为，不触碰已发放的 Maocoin 和链上 MAO。
 *
 * 所有事件结构都是 strict：多出的字段（例如误传的邮箱）会被拒绝，防止个人数据进入公开日志。
 *
 * 阈值尚未确定（等有真实交易数据后由负责人定），在此之前 assess 一律返回 none，不处罚任何人。
 */

export type RiskParty = "buyer" | "supplier";
export type RiskLevel = "none" | "warning" | "restricted" | "suspended";

export type RiskPolicy = {
  /** 政策版本，写进每条处罚事件，便于事后核对按哪版规则执行 */
  version: string;
  /** 统计窗口（天） */
  windowDays: number;
  /** 窗口内订单数少于此值时不评估，避免小样本误判 */
  minOrders: number;
  /** 责任退款率阈值（基点，1% = 100）；null 表示该级别未启用 */
  thresholds: { warning: number | null; restricted: number | null; suspended: number | null };
  /** 限制期（天），期满自动恢复 */
  restrictDays: number | null;
};

export const RISK_POLICY: RiskPolicy = {
  version: "draft-2026-12-03",
  windowDays: 30,
  minOrders: 0,
  thresholds: { warning: null, restricted: null, suspended: null },
  restrictDays: null,
};

export type RefundStats = {
  party: RiskParty;
  ref: string;
  since: string;
  orders: number;
  capturedUsd: string;
  /** 所有退款（不论责任方） */
  refunds: number;
  refundedUsd: string;
  /** 本方被判为责任方的退款（含商家承诺无条件退款的买家原因退款） */
  liableRefunds: number;
  liableRefundedUsd: string;
};

/** 从公开事件统计某个买家或商家在窗口内的成交与退款 */
export async function refundStats(db: Sql, party: RiskParty, ref: string, since: Date): Promise<RefundStats> {
  const orderFilter =
    party === "buyer"
      ? "public->>'buyerRef' = $1"
      : "public->'payables' @> jsonb_build_array(jsonb_build_object('supplierId', $1::text))";
  const { rows: caps } = await db.query<{ order_id: string; amount: string }>(
    `SELECT public->>'orderId' AS order_id, public->>'amountUsd' AS amount
       FROM events WHERE type = 'PaymentCaptured' AND ${orderFilter} AND occurred_at >= $2`,
    [ref, since.toISOString()],
  );
  const orderIds = caps.map((r) => r.order_id);
  const { rows: refs } = orderIds.length
    ? await db.query<{ amount: string; liability: string; unconditional: string | null; supplier_id: string | null }>(
        `SELECT public->>'amountUsd' AS amount, public->>'liability' AS liability,
                public->>'unconditionalPromise' AS unconditional, public->>'supplierId' AS supplier_id
           FROM events WHERE type IN ('PaymentRefunded', 'ChargebackRecorded') AND public->>'orderId' = ANY($1)`,
        [orderIds],
      )
    : { rows: [] };

  const liable = refs.filter((r) => {
    const payer = r.liability === "buyer" && r.unconditional === "true" ? "supplier" : r.liability;
    if (party === "buyer") return payer === "buyer";
    return payer === "supplier" && (r.supplier_id === null || r.supplier_id === ref);
  });
  const total = (xs: { amount: string }[]): Amount => xs.reduce((s, r) => s + parseAmount(r.amount), 0n);
  return {
    party,
    ref,
    since: since.toISOString(),
    orders: caps.length,
    capturedUsd: formatAmount(total(caps)),
    refunds: refs.length,
    refundedUsd: formatAmount(total(refs)),
    liableRefunds: liable.length,
    liableRefundedUsd: formatAmount(total(liable)),
  };
}

/** 按政策评估等级。纯函数，任何人可以用公开统计重算。 */
export function assess(stats: RefundStats, policy: RiskPolicy = RISK_POLICY) {
  const rateBps = stats.orders === 0 ? 0 : Math.floor((stats.liableRefunds * 10000) / stats.orders);
  const base = { rateBps, policyVersion: policy.version };
  if (stats.orders < policy.minOrders) return { ...base, level: "none" as RiskLevel, reasonCode: "INSUFFICIENT_SAMPLE" };
  const t = policy.thresholds;
  if (t.suspended !== null && rateBps >= t.suspended) return { ...base, level: "suspended" as RiskLevel, reasonCode: "REFUND_RATE" };
  if (t.restricted !== null && rateBps >= t.restricted) return { ...base, level: "restricted" as RiskLevel, reasonCode: "REFUND_RATE" };
  if (t.warning !== null && rateBps >= t.warning) return { ...base, level: "warning" as RiskLevel, reasonCode: "REFUND_RATE" };
  return { ...base, level: "none" as RiskLevel, reasonCode: "OK" };
}

/** 风控事件：只含匿名标识和原因代码，不含个人数据；写入公开日志 */
const party = z.enum(["buyer", "supplier"]);
const ref = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const decision = z.object({
  party,
  ref,
  reasonCode: z.string().regex(/^[A-Z_]{2,40}$/),
  policyVersion: z.string().max(40),
  rateBps: z.number().int().min(0).max(10000).optional(),
}).strict();

export const RISK_EVENT_SCHEMAS: Record<string, z.ZodTypeAny> = {
  AccountWarned: decision,
  AccountRestricted: decision.extend({ until: z.string().datetime() }).strict(),
  AccountSuspended: decision,
  AccountReinstated: decision,
  AppealFiled: z.object({ party, ref, decisionSeq: z.number().int().min(0) }).strict(),
  AppealResolved: z.object({ party, ref, decisionSeq: z.number().int().min(0), upheld: z.boolean(), reasonCode: z.string().regex(/^[A-Z_]{2,40}$/) }).strict(),
};
