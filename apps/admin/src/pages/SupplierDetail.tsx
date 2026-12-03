import { Link, useParams } from "react-router";
import { query } from "../api";
import { useCounts } from "../components/Layout";
import { Decide } from "../components/Decide";
import { DOC_TYPES, MARKET, PRODUCT_STATUS, PROVENANCE, SUPPLIER_REASONS, SUPPLIER_STATUS } from "../labels";
import { PrivateFile, Tag, useLoad, when } from "../util";

type Supplier = {
  supplierId: string;
  status: string;
  companyName: string | null;
  companyNameEn: string | null;
  province: string | null;
  city: string | null;
  categories: string[];
  documents: { documentId: string; docType: string; sha256: string; mime: string }[];
  provenance: Record<string, string>;
  attestation: { at: string; seq: number; contentHash: string } | null;
  rejection: { reasonCode: string; note?: string } | null;
  shipping: { market: string; rule: Record<string, unknown> }[];
};
type ProductItem = { productId: string; status: string; title: string; category: string };

function Field({ label, value, prov }: { label: string; value: string | null; prov?: string | undefined }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>
        <span className={prov === "ai_inferred" ? "prov-ai" : ""}>{value ?? "—"}</span>
        {prov && <span className="xs faint"> · {PROVENANCE[prov] ?? prov}</span>}
      </dd>
    </>
  );
}

export function SupplierDetail() {
  const { supplierId = "" } = useParams();
  const { refreshCounts } = useCounts();
  const s = useLoad(() => query<Supplier>("supplier.get", { supplierId }), [supplierId]);
  const p = useLoad(() => query<{ items: ProductItem[] }>("admin.products", { supplierId }), [supplierId]);
  if (s.error) return <p className="error">{s.error}</p>;
  if (!s.data) return <p className="muted">正在读取…</p>;
  const x = s.data;
  return (
    <>
      <Link to="/suppliers" className="crumb">
        ← 商家审核
      </Link>
      <div className="page-head">
        <div>
          <h1>{x.companyName ?? "（未填写公司名称）"}</h1>
          <p className="muted">
            <code>{x.supplierId}</code> · <Tag map={SUPPLIER_STATUS} value={x.status} />
          </p>
        </div>
      </div>
      <div className="detail">
        <div className="stack">
          <section className="panel">
            <h2>公司资料</h2>
            <dl className="kv">
              <Field label="公司名称" value={x.companyName} prov={x.provenance.companyName} />
              <Field label="英文名称" value={x.companyNameEn} prov={x.provenance.companyNameEn} />
              <Field label="省份 / 城市" value={[x.province, x.city].filter(Boolean).join(" ") || null} prov={x.provenance.province} />
              <Field label="经营类目" value={x.categories.join("、") || null} />
            </dl>
          </section>
          <section className="panel">
            <h2>证件</h2>
            {x.documents.length === 0 ? (
              <p className="muted">还没有上传证件。</p>
            ) : (
              <div className="files">
                {x.documents.map((d) => (
                  <PrivateFile key={d.documentId} sha256={d.sha256} mime={d.mime} caption={DOC_TYPES[d.docType] ?? d.docType} />
                ))}
              </div>
            )}
            <p className="xs faint" style={{ marginTop: "0.6rem" }}>
              证件原件只有商家本人和管理员能看；公开账本里只有它们的哈希。点开可查看大图或文件。
            </p>
          </section>
          <section className="panel">
            <h2>盖章确认</h2>
            {x.attestation ? (
              <dl className="kv">
                <dt>时间</dt>
                <dd>{when(x.attestation.at)}</dd>
                <dt>账本记录</dt>
                <dd className="num">第 {x.attestation.seq} 条</dd>
                <dt>内容哈希</dt>
                <dd>
                  <code>{x.attestation.contentHash}</code>
                </dd>
              </dl>
            ) : (
              <p className="muted">商家还没有盖章确认资料。</p>
            )}
            {x.rejection && (
              <p className="notice" style={{ marginTop: "0.75rem" }}>
                上次驳回：{SUPPLIER_REASONS.find(([c]) => c === x.rejection!.reasonCode)?.[1] ?? x.rejection.reasonCode}
                {x.rejection.note ? `。${x.rejection.note}` : ""}
              </p>
            )}
          </section>
          <section className="panel">
            <h2>运费设置</h2>
            {x.shipping.length === 0 ? (
              <p className="muted">还没有设置，买家看不到这家的商品。</p>
            ) : (
              <dl className="kv">
                {x.shipping.map((r) => (
                  <Field key={r.market} label={`发往${MARKET[r.market] ?? r.market}`} value={r.rule.mode === "platform" ? "平台物流（4PX）" : `自己发货：首重 ${r.rule.firstWeightKg} 千克 ¥${r.rule.firstPrice}，续重每 ${r.rule.stepWeightKg} 千克 ¥${r.rule.stepPrice}`} />
                ))}
              </dl>
            )}
          </section>
          <section>
            <h2 style={{ marginBottom: "0.6rem" }}>商品（{p.data?.items.length ?? 0}）</h2>
            <div className="table-wrap">
              <table>
                <tbody>
                  {p.data?.items.map((i) => (
                    <tr key={i.productId}>
                      <td>
                        <Link to={`/products/${i.productId}`}>{i.title}</Link>
                      </td>
                      <td className="faint">{i.category}</td>
                      <td className="r">
                        <Tag map={PRODUCT_STATUS} value={i.status} />
                      </td>
                    </tr>
                  ))}
                  {p.data && p.data.items.length === 0 && (
                    <tr>
                      <td className="empty">还没有商品</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
        <aside>
          {x.status === "submitted" ? (
            <Decide op="supplier.review" idField="supplierId" id={x.supplierId} reasons={SUPPLIER_REASONS} approveText="通过" onDone={async () => (await s.reload(), await refreshCounts())} />
          ) : (
            <div className="panel">
              <h3>审核</h3>
              <p className="muted" style={{ marginTop: "0.5rem" }}>
                {x.status === "approved" ? "已通过审核。" : x.status === "rejected" ? "已驳回，等商家修改后重新盖章提交。" : "商家还没有提交资料。"}
              </p>
            </div>
          )}
        </aside>
      </div>
    </>
  );
}
