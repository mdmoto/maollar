import { Link } from "react-router";
import { query } from "../api";
import { money, useLoad } from "../util";

type Item = { account: string; asset: string; posted: string; pending: string; party: string; name: string | null };

export function Payables() {
  const { data, error } = useLoad(() => query<{ items: Item[] }>("admin.payables"), []);
  const owed = (data?.items ?? []).filter((i) => Number(i.posted) !== 0 || Number(i.pending) !== 0);
  return (
    <>
      <div className="page-head">
        <div>
          <h1>应付结算</h1>
          <p className="muted">平台收款后欠商家和物流商的钱。商家按出厂价的原币（人民币）记账，汇率波动由经营预算承担。</p>
        </div>
      </div>
      <p className="notice" style={{ marginBottom: "1rem" }}>
        付款功能还没开：结算周期待定（docs/07 A8），付款渠道 Airwallex 尚未开通（A3）。这里先只看应付余额。
      </p>
      {error && <p className="error">{error}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>收款方</th>
              <th>账户</th>
              <th className="r">应付（已入账）</th>
              <th className="r">预留中</th>
            </tr>
          </thead>
          <tbody>
            {owed.map((i) => (
              <tr key={i.account}>
                <td>
                  {i.party.startsWith("supplier:") ? <Link to={`/suppliers/${i.party.slice(9)}`}>{i.name ?? i.party.slice(9)}</Link> : `物流商 ${i.name}`}
                </td>
                <td>
                  <code>{i.account}</code>
                </td>
                <td className="r num">{money(i.posted, i.asset)}</td>
                <td className="r num faint">{Number(i.pending) ? money(i.pending, i.asset) : "—"}</td>
              </tr>
            ))}
            {data && owed.length === 0 && (
              <tr>
                <td colSpan={4} className="empty">
                  目前没有应付款
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="xs faint" style={{ marginTop: "0.5rem" }}>
        余额为负表示商家欠平台（例如商家责任退款扣款超过了应付），会从后续结算中扣回。
      </p>
    </>
  );
}
