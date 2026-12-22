import { useNavigate, useSearchParams } from "react-router";
import { query } from "../api";
import { PRODUCT_STATUS } from "../labels";
import { Tag, useLoad, when } from "../util";

type Item = { productId: string; status: string; title: string; category: string; supplierId: string; supplierName: string | null; attestedAt: string | null };
const TABS: [string | undefined, string][] = [
  ["attested", "待审核"],
  ["approved", "在售"],
  ["rejected", "已驳回"],
  ["delisted", "已下架"],
  ["draft", "商家整理中"],
  [undefined, "全部"],
];

export function Products() {
  const [params, setParams] = useSearchParams();
  const status = params.has("status") ? params.get("status") || undefined : "attested";
  const navigate = useNavigate();
  const { data, error } = useLoad(() => query<{ items: Item[] }>("admin.products", status ? { status } : {}), [status]);
  return (
    <>
      <div className="page-head">
        <div>
          <h1>商品审核</h1>
          <p className="muted">看图片、参数和证据是否一致，出厂价是否合理。通过后按零利润公式生成售价并上架。</p>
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
              <th>商品</th>
              <th>商家</th>
              <th>类目</th>
              <th>状态</th>
              <th>盖章时间</th>
            </tr>
          </thead>
          <tbody>
            {data?.items.map((p) => (
              <tr key={p.productId} className="link" onClick={() => navigate(`/products/${p.productId}`)}>
                <td>{p.title}</td>
                <td>{p.supplierName ?? <code>{p.supplierId}</code>}</td>
                <td className="faint">{p.category}</td>
                <td>
                  <Tag map={PRODUCT_STATUS} value={p.status} />
                </td>
                <td className="num">{when(p.attestedAt)}</td>
              </tr>
            ))}
            {data && data.items.length === 0 && (
              <tr>
                <td colSpan={5} className="empty">
                  {status === "attested" ? "没有待审核的商品" : "没有记录"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
