import { useEffect, useState } from "react";
import { Link } from "react-router";
import { command, explain, query } from "../api";
import { SUPPLIER_STATUS } from "../labels";
import { useSession } from "../session";

type Mandate = { mandateId: string; agentName: string; scopes: string[]; expiresAt: string; revokedAt: string | null };
const SCOPE_TEXT: Record<string, string> = { "catalog.write": "整理和上传商品", "orders.fulfil": "查看订单、登记发货" };

export function Me() {
  const { supplier, signOut } = useSession();
  const s = supplier!;
  const [mandates, setMandates] = useState<Mandate[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = () => query<{ items: Mandate[] }>("mandate.list").then((r) => setMandates(r.items), (e) => setError(explain(e)));
  useEffect(() => {
    void load();
  }, []);

  async function revoke(id: string) {
    try {
      await command("mandate.revoke", { mandateId: id });
      await load();
    } catch (e) {
      setError(explain(e));
    }
  }

  const active = mandates.filter((m) => !m.revokedAt && new Date(m.expiresAt) > new Date());
  return (
    <>
      <div className="page-head">
        <h1>我的</h1>
      </div>
      <div className="stack" style={{ gap: "2rem" }}>
        <section>
          <h2>{s.companyName ?? "未填写公司名称"}</h2>
          <p className="muted">
            {[s.province, s.city].filter(Boolean).join(" ")} · {SUPPLIER_STATUS[s.status] ?? s.status} · <Link to="/setup">入驻资料</Link>
          </p>
        </section>
        <section>
          <h2>已授权的助手</h2>
          {error && <p className="error">{error}</p>}
          {active.length === 0 ? (
            <p className="muted">没有授权任何助手。</p>
          ) : (
            <ul className="list">
              {active.map((m) => (
                <li key={m.mandateId}>
                  <div className="item">
                    <span>
                      {m.agentName}
                      <span className="muted small"> 可以{m.scopes.map((x) => SCOPE_TEXT[x] ?? x).join("、")}，{new Date(m.expiresAt).toLocaleDateString("zh-CN")} 到期</span>
                    </span>
                    <button className="quiet" onClick={() => revoke(m.mandateId)}>
                      撤销
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
        <button className="quiet" onClick={signOut}>
          退出登录
        </button>
      </div>
    </>
  );
}
