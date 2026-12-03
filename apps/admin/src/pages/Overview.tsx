import { Link } from "react-router";
import { useCounts } from "../components/Layout";
import { accountName } from "../labels";
import { money, usd } from "../util";

const MAIN = ["USD:fund:reserve", "USD:ops:budget", "USD:platform:profit"];

export function Overview() {
  const { overview: o } = useCounts();
  if (!o) return <p className="muted">正在读取…</p>;
  const pct = Math.min(100, (Number(o.gmv.progressUsd) / Number(o.gmv.tierEndsAtUsd)) * 100);
  const accounts = [...o.accounts].sort((a, b) => (MAIN.indexOf(a.account) + 1 || 99) - (MAIN.indexOf(b.account) + 1 || 99));
  return (
    <div className="stack" style={{ gap: "1.5rem" }}>
      <div className="page-head">
        <div>
          <h1>总览</h1>
          <p className="muted">需要处理的事项和平台账户。数字来自公开账本，任何人都可以重算核对。</p>
        </div>
      </div>

      <section className="stats" aria-label="待处理">
        <Link to="/suppliers" className={`stat ${o.suppliers.submitted ? "attention" : ""}`}>
          <span className="label">待审核商家</span>
          <span className="value">{o.suppliers.submitted ?? 0}</span>
        </Link>
        <Link to="/products" className={`stat ${o.products.attested ? "attention" : ""}`}>
          <span className="label">待审核商品</span>
          <span className="value">{o.products.attested ?? 0}</span>
        </Link>
        <Link to="/orders?status=paid" className="stat">
          <span className="label">已付款待发货</span>
          <span className="value">{o.orders.paid ?? 0}</span>
        </Link>
        <Link to="/orders?status=shipped" className="stat">
          <span className="label">运输中</span>
          <span className="value">{o.orders.shipped ?? 0}</span>
        </Link>
        <div className="stat">
          <span className="label">在售商品 / 已通过商家</span>
          <span className="value">
            {o.products.approved ?? 0} / {o.suppliers.approved ?? 0}
          </span>
        </div>
      </section>

      <section className="panel">
        <div className="spread" style={{ marginBottom: "0.6rem" }}>
          <h2>GMV 与发行档位</h2>
          <span className="muted xs">公开账本共 {o.logSize} 条记录</span>
        </div>
        <p>
          当前第 <b>{o.gmv.tier}</b> 档，累计有效 GMV <b className="num">{usd(o.gmv.progressUsd)}</b>，本档到 <span className="num">{usd(o.gmv.tierEndsAtUsd)}</span> 结束。
        </p>
        <div style={{ height: 8, background: "var(--rule-soft)", borderRadius: 8, marginTop: "0.6rem", overflow: "hidden" }} role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
          <div style={{ width: `${pct}%`, height: "100%", background: "var(--brand)" }} />
        </div>
      </section>

      <section>
        <h2 style={{ marginBottom: "0.6rem" }}>平台账户</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>账户</th>
                <th>编码</th>
                <th className="r">已入账</th>
                <th className="r">预留中</th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((a) => (
                <tr key={a.account}>
                  <td>{accountName(a.account)}</td>
                  <td>
                    <code>{a.account}</code>
                  </td>
                  <td className="r num">{money(a.posted, a.asset)}</td>
                  <td className="r num faint">{Number(a.pending) ? money(a.pending, a.asset) : "—"}</td>
                </tr>
              ))}
              {accounts.length === 0 && (
                <tr>
                  <td colSpan={4} className="empty">
                    还没有任何资金往来
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <p className="xs faint" style={{ marginTop: "0.5rem" }}>
          外部账户记录钱从哪里来、到哪里去，余额为负是正常的（例如"买家付款"是钱的来源）。平台利润账户被锁定，任何转账都会被数据库拒绝。
        </p>
      </section>
    </div>
  );
}
