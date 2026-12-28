import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { command, query } from "../api";
import { ConfirmBar } from "../components/ConfirmBar";
import { useCounts } from "../components/Layout";
import { Decide } from "../components/Decide";
import { EVIDENCE_KINDS, FACT_NAMES, PRODUCT_REASONS, PRODUCT_STATUS, PROVENANCE, UNITS } from "../labels";
import { money, PrivateFile, Tag, useLoad, usd, when } from "../util";

type Fact = { key: string; value: string | Record<string, string>; unit?: string; provenance: string; confidence?: number };
type Sku = {
  id: string;
  attributes: Record<string, string>;
  facts: Fact[];
  evidence: { evidenceId: string; kind: string; sha256: string; mime: string; factKeys: string[] }[];
  media_ids: string[];
  cost: { currency: string; amount: string; costUsd: string; moq: number; leadTimeDays: number; usdRate?: string } | null;
  price: { priceUsd: string; version: number } | null;
};
type Product = {
  id: string;
  supplier_id: string;
  status: string;
  title: Record<string, string>;
  description: Record<string, string>;
  category: string;
  media: { mediaId: string; sha256: string; mime: string; role: string; provenance: string; derivedFrom?: string; edit?: string }[];
  sources: { sourceId: string; kind: string; sha256: string }[];
  attestation: { at: string; seq: number; contentHash: string } | null;
  rejection: { reasonCode: string; note?: string } | null;
};
const LANG: Record<string, string> = { zh: "中文", en: "英文", th: "泰文", ar: "阿语" };

const COUNTRY: Record<string, string> = { CN: "中国" };
const factValue = (f: Fact) => {
  const v = typeof f.value === "string" ? f.value : (f.value.zh ?? f.value.en ?? Object.values(f.value)[0] ?? "");
  if (f.key === "schema:countryOfOrigin") return COUNTRY[v] ?? v;
  return f.unit ? `${v} ${UNITS[f.unit] ?? f.unit}` : v;
};
const byLang = (t: Record<string, string>) => Object.entries(t).sort(([a], [b]) => (Object.keys(LANG).indexOf(a) + 1 || 9) - (Object.keys(LANG).indexOf(b) + 1 || 9));

/** 平台下架或重新上架（平台下架的商品，商家不能自己重新上架） */
function ListingToggle({ productId, listed, onDone }: { productId: string; listed: boolean; onDone: () => Promise<unknown> }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  async function go() {
    setConfirming(false);
    setBusy(true);
    setErr(null);
    try {
      await command(listed ? "product.delist" : "product.relist", listed ? { productId, ...(note.trim() ? { note: note.trim() } : {}) } : { productId });
      await onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div style={{ marginTop: "0.75rem" }} className="stack">
      {listed && <input placeholder="下架原因（选填，会写进账本）" value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} />}
      {confirming ? (
        <ConfirmBar message="下架后买家看不到这件商品，也不能下单。已有订单不受影响。确定下架？" confirmLabel="确定下架" busy={busy} onConfirm={() => void go()} onCancel={() => setConfirming(false)} />
      ) : (
        <button type="button" className={listed ? "quiet" : ""} disabled={busy} onClick={() => (listed ? setConfirming(true) : void go())}>
          {listed ? "下架" : "重新上架"}
        </button>
      )}
      {err && <p className="error">{err}</p>}
    </div>
  );
}

export function ProductDetail() {
  const { productId = "" } = useParams();
  const { refreshCounts } = useCounts();
  const { data, error, reload } = useLoad(() => query<{ product: Product; skus: Sku[] }>("product.get", { productId }), [productId]);
  const [estimates, setEstimates] = useState<Record<string, string>>({});

  // 还没通过的商品没有正式售价：按今天的汇率和当前档位估一个，供审核参考
  useEffect(() => {
    if (!data) return;
    void Promise.all(
      data.skus.filter((s) => s.cost && !s.price).map((s) => query<{ priceUsd: string }>("pricing.quote", { costUsd: s.cost!.costUsd, variableFeeBps: 290 }).then((q) => [s.id, q.priceUsd] as const).catch(() => null)),
    ).then((r) => setEstimates(Object.fromEntries(r.filter(Boolean) as [string, string][])));
  }, [data]);

  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">正在读取…</p>;
  const { product: p, skus } = data;
  const images = p.media.filter((m) => m.role === "image");
  return (
    <>
      <Link to="/products" className="crumb">
        ← 商品审核
      </Link>
      <div className="page-head">
        <div>
          <h1>{p.title.zh ?? p.title.en}</h1>
          <p className="muted">
            <code>{p.id}</code> · <Tag map={PRODUCT_STATUS} value={p.status} /> · {p.category} · <Link to={`/suppliers/${p.supplier_id}`}>查看商家</Link>
          </p>
        </div>
      </div>
      <div className="detail">
        <div className="stack">
          <section className="panel">
            <h2>图片（{images.length}）</h2>
            <div className="files">
              {images.map((m, i) => (
                <PrivateFile key={m.mediaId} sha256={m.sha256} mime={m.mime} caption={`${i + 1} · ${PROVENANCE[m.provenance] ?? m.provenance}${m.derivedFrom ? ` · AI 处理过（${m.edit ?? "已改动"}）` : ""}`} />
              ))}
            </div>
          </section>
          <section className="panel">
            <h2>名称和介绍</h2>
            <div className="langs">
              {byLang(p.title).map(([k, v]) => (
                <div key={k}>
                  <span>{LANG[k] ?? k}</span>
                  <span dir={k === "ar" ? "rtl" : undefined}>{v}</span>
                </div>
              ))}
            </div>
            <hr style={{ border: 0, borderTop: "1px solid var(--rule-soft)", margin: "0.85rem 0" }} />
            <div className="langs">
              {byLang(p.description).map(([k, v]) => (
                <div key={k}>
                  <span>{LANG[k] ?? k}</span>
                  <span dir={k === "ar" ? "rtl" : undefined} className="muted">
                    {v}
                  </span>
                </div>
              ))}
            </div>
          </section>
          {skus.map((s, i) => (
            <section className="panel" key={s.id}>
              <h2>
                规格 {i + 1}
                {Object.keys(s.attributes).length > 0 && <span className="muted"> · {Object.values(s.attributes).join(" / ")}</span>}
              </h2>
              <div className="table-wrap" style={{ border: 0 }}>
                <table>
                  <thead>
                    <tr>
                      <th>参数</th>
                      <th>值</th>
                      <th>来源</th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.facts.map((f) => (
                      <tr key={f.key}>
                        <td>{FACT_NAMES[f.key] ?? f.key}</td>
                        <td className={f.provenance === "ai_inferred" ? "prov-ai" : ""}>{factValue(f)}</td>
                        <td className="faint">
                          {PROVENANCE[f.provenance] ?? f.provenance}
                          {s.evidence.some((e) => e.factKeys.includes(f.key)) && <span className="tag ok" style={{ marginLeft: "0.4rem" }}>有证据</span>}
                          {f.confidence !== undefined && ` · 置信度 ${f.confidence}`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <dl className="kv" style={{ marginTop: "0.85rem" }}>
                <dt>出厂价</dt>
                <dd className="num">{s.cost ? `${money(s.cost.amount, s.cost.currency)}（约 ${usd(s.cost.costUsd)}），${s.cost.moq} 件起订，${s.cost.leadTimeDays} 天发货` : "—"}</dd>
                <dt>买家售价</dt>
                <dd className="num">{s.price ? `${usd(s.price.priceUsd)}（第 ${s.price.version} 版）` : estimates[s.id] ? `约 ${usd(estimates[s.id]!)}，通过时按当时汇率和档位定价` : "—"}</dd>
              </dl>
              {s.evidence.length > 0 && (
                <>
                  <h3 style={{ margin: "0.9rem 0 0.5rem" }}>证据</h3>
                  <div className="files">
                    {s.evidence.map((e) => (
                      <PrivateFile key={e.evidenceId} sha256={e.sha256} mime={e.mime} caption={`${EVIDENCE_KINDS[e.kind] ?? e.kind} · 证明 ${e.factKeys.map((k) => FACT_NAMES[k] ?? k).join("、")}`} />
                    ))}
                  </div>
                </>
              )}
            </section>
          ))}
          {p.sources.length > 0 && (
            <section className="panel">
              <h2>商家提供的原始素材（{p.sources.length}）</h2>
              <p className="xs faint" style={{ marginBottom: "0.6rem" }}>
                整理助手据此生成上面的内容。商家写的文字属于私密内容，这里只显示文件。
              </p>
              <div className="files">
                {p.sources
                  .filter((x) => x.kind === "file")
                  .map((x) => (
                    <PrivateFile key={x.sourceId} sha256={x.sha256} caption="素材文件" />
                  ))}
              </div>
              <p className="xs faint" style={{ marginTop: "0.5rem" }}>
                文字说明 {p.sources.filter((x) => x.kind === "text").length} 条，链接 {p.sources.filter((x) => x.kind === "url").length} 条
              </p>
            </section>
          )}
        </div>
        <aside className="stack">
          {p.status === "attested" ? (
            <Decide op="product.review" idField="productId" id={p.id} reasons={PRODUCT_REASONS} approveText="通过并上架" onDone={async () => (await reload(), await refreshCounts())} />
          ) : (
            <div className="panel">
              <h3>审核</h3>
              <p className="muted" style={{ marginTop: "0.5rem" }}>
                {p.status === "approved" ? "已上架。" : p.status === "rejected" ? "已驳回，等商家修改后重新盖章。" : p.status === "delisted" ? "已下架，买家看不到，也不能下单。" : "商家还没有盖章确认，暂不能审核。"}
              </p>
              {(p.status === "approved" || p.status === "delisted") && <ListingToggle productId={p.id} listed={p.status === "approved"} onDone={async () => (await reload(), await refreshCounts())} />}
            </div>
          )}
          <div className="panel">
            <h3>盖章确认</h3>
            {p.attestation ? (
              <dl className="kv" style={{ marginTop: "0.5rem" }}>
                <dt>时间</dt>
                <dd>{when(p.attestation.at)}</dd>
                <dt>账本记录</dt>
                <dd>第 {p.attestation.seq} 条</dd>
              </dl>
            ) : (
              <p className="muted" style={{ marginTop: "0.5rem" }}>
                未盖章
              </p>
            )}
            {p.rejection && <p className="notice" style={{ marginTop: "0.6rem" }}>上次驳回：{PRODUCT_REASONS.find(([c]) => c === p.rejection!.reasonCode)?.[1] ?? p.rejection.reasonCode}{p.rejection.note ? `。${p.rejection.note}` : ""}</p>}
          </div>
        </aside>
      </div>
    </>
  );
}
