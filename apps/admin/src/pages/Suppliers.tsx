import { useNavigate, useSearchParams } from "react-router";
import { query } from "../api";
import { SUPPLIER_STATUS } from "../labels";
import { Tag, useLoad, when } from "../util";

type Item = { supplierId: string; status: string; companyName: string | null; companyNameEn: string | null; location: string; attestedAt: string | null; products: number };
const TABS: [string | undefined, string][] = [
  ["submitted", "待审核"],
  ["approved", "已通过"],
  ["rejected", "已驳回"],
  ["joined", "填写资料中"],
  ["invited", "已邀请未加入"],
  [undefined, "全部"],
];

export function Suppliers() {
  const [params, setParams] = useSearchParams();
  const status = params.has("status") ? params.get("status") || undefined : "submitted";
  const navigate = useNavigate();
  const { data, error } = useLoad(() => query<{ items: Item[] }>("admin.suppliers", status ? { status } : {}), [status]);
  return (
    <>
      <div className="page-head">
        <div>
          <h1>商家审核</h1>
          <p className="muted">核对营业执照与填写的资料一致后通过。通过后商家才能给商品盖章上架。</p>
        </div>
      </div>
      <div className="tabs">
        {TABS.map(([v, t]) => (
          <button key={t} type="button" aria-pressed={status === v} onClick={() => setParams({ status: v ?? "" })}>
            {t}
          </button>
        ))}
      </div>
      {error && <p className="error">{error}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>公司</th>
              <th>所在地</th>
              <th>状态</th>
              <th>盖章时间</th>
              <th className="r">商品</th>
            </tr>
          </thead>
          <tbody>
            {data?.items.map((s) => (
              <tr key={s.supplierId} className="link" onClick={() => navigate(`/suppliers/${s.supplierId}`)}>
                <td>
                  {s.companyName ?? <span className="faint">（未填写）</span>}
                  {s.companyNameEn && <div className="xs faint">{s.companyNameEn}</div>}
                </td>
                <td>{s.location || "—"}</td>
                <td>
                  <Tag map={SUPPLIER_STATUS} value={s.status} />
                </td>
                <td className="num">{when(s.attestedAt)}</td>
                <td className="r num">{s.products}</td>
              </tr>
            ))}
            {data && data.items.length === 0 && (
              <tr>
                <td colSpan={5} className="empty">
                  {status === "submitted" ? "没有待审核的商家" : "没有记录"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
