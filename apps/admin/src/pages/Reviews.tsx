import { useState } from "react";
import { command, explain, query } from "../api";
import { useLoad } from "../util";

type Item = { id: string; buyerRef: string; email: string | null; requestedAt: string; orders: number; payoutBound: boolean; maocoinAvailable: string };

/**
 * 安全审核（docs/07 A31）：没有通行密钥的买家申请移除身份验证器。
 * 先通过邮件或客服核实是本人（例如订单信息、付款卡后四位、收货地址），再通过；通过后 7 天内不能兑换。
 */
export function Reviews() {
  const { data, error, reload } = useLoad(() => query<{ items: Item[] }>("security.resetReviews"), []);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [fail, setFail] = useState<string | null>(null);

  async function decide(id: string, decision: "approve" | "reject") {
    setBusy(id);
    setFail(null);
    try {
      await command("security.decideReset", { id, decision, ...(notes[id] ? { note: notes[id] } : {}) });
      await reload();
    } catch (e) {
      setFail(explain(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>安全审核</h1>
          <p className="muted">买家丢了身份验证器、又没有通行密钥时，只能申请人工移除。通过前先核实是本人：拿到邮箱的人也能提交这个申请。</p>
        </div>
      </div>
      <p className="notice" style={{ marginBottom: "1rem" }}>
        核实建议：用账户邮箱联系买家，请对方说出最近一笔订单的商品和收货城市、付款卡后四位。说不上来的一律拒绝。通过后该账户 7 天内不能兑换，买家会收到邮件，邮件里有冻结链接。
      </p>
      {error && <p className="error">{error}</p>}
      {fail && <p className="error">{fail}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>买家</th>
              <th>申请时间</th>
              <th className="r">订单</th>
              <th>收币地址</th>
              <th className="r">可兑换 Maocoin</th>
              <th>备注</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(data?.items ?? []).map((i) => (
              <tr key={i.id}>
                <td>
                  {i.email ?? "（无邮箱）"}
                  <div className="xs faint">
                    <code>{i.buyerRef}</code>
                  </div>
                </td>
                <td className="num">{new Date(i.requestedAt).toLocaleString("zh-CN")}</td>
                <td className="r num">{i.orders}</td>
                <td>{i.payoutBound ? "已绑定" : "未绑定"}</td>
                <td className="r num">{Number(i.maocoinAvailable).toLocaleString("en-US", { maximumFractionDigits: 2 })}</td>
                <td>
                  <input
                    aria-label="审核备注"
                    placeholder="如何核实的"
                    value={notes[i.id] ?? ""}
                    onChange={(e) => setNotes({ ...notes, [i.id]: e.target.value })}
                  />
                </td>
                <td className="r" style={{ whiteSpace: "nowrap" }}>
                  <button type="button" disabled={busy === i.id || !notes[i.id]?.trim()} onClick={() => void decide(i.id, "approve")}>
                    通过
                  </button>{" "}
                  <button type="button" className="quiet" disabled={busy === i.id} onClick={() => void decide(i.id, "reject")}>
                    拒绝
                  </button>
                </td>
              </tr>
            ))}
            {data && data.items.length === 0 && (
              <tr>
                <td colSpan={7} className="empty">
                  没有待审核的申请
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="xs faint" style={{ marginTop: "0.5rem" }}>
        通过时必须写明如何核实，备注随审核结果保存。
      </p>
    </>
  );
}
