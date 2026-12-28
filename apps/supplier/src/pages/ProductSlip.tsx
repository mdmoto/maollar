import { useCallback, useEffect, useState } from "react";
import { Link, useLocation, useParams } from "react-router";
import { command, explain, privateFileUrl, query } from "../api";
import { MaterialDrop } from "../components/MaterialDrop";
import { Seal } from "../components/Seal";
import { sendMaterials } from "../intake";
import { COUNTRIES, FACT_NAMES, missingText, PRODUCT_STATUS, UNITS } from "../labels";
import { useSession } from "../session";

type Fact = { key: string; value: string | Record<string, string>; unit?: string; provenance: string; confidence?: number };
type Sku = {
  id: string;
  attributes: Record<string, string>;
  facts: Fact[];
  evidence: unknown[];
  cost: { currency: string; amount: string; costUsd: string; moq: number; leadTimeDays: number } | null;
  price: { priceUsd: string; costUsd: string; variableFeesUsd: string; fundReserveUsd: string; operatingBudgetUsd: string } | null;
};
type Product = {
  id: string;
  status: string;
  title: Record<string, string>;
  description: Record<string, string>;
  media: { mediaId: string; sha256: string; mime: string; role: string; provenance: string }[];
  rejection: { reasonCode: string; note?: string } | null;
};
type Preview = { contentHash: string; missing: string[] };

const LANGS: [string, string][] = [
  ["zh", "中文"],
  ["en", "英语"],
  ["th", "泰语"],
  ["ar", "阿拉伯语"],
];
const usd = (s: string) => `$${Number(s).toFixed(2)}`;
const PROV_CLASS: Record<string, string> = { ai_inferred: "p-ai", supplier_declared: "p-sup", evidence_backed: "p-sup p-ev" };

function factValue(f: Fact) {
  const v = typeof f.value === "string" ? f.value : (f.value.zh ?? Object.values(f.value)[0] ?? "");
  if (f.key === "schema:countryOfOrigin") return COUNTRIES[v] ?? v;
  return f.unit ? `${v} ${UNITS[f.unit] ?? f.unit}` : v;
}

function Photo({ sha }: { sha: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let u: string | null = null;
    void privateFileUrl(sha).then((x) => setUrl((u = x)));
    return () => {
      if (u) URL.revokeObjectURL(u);
    };
  }, [sha]);
  return <figure>{url ? <img src={url} alt="" /> : <span>照片</span>}</figure>;
}

/** 商品确认单：整理助手整理好的内容，商家核对后盖章 */
export function ProductSlip() {
  const { productId = "" } = useParams();
  const location = useLocation();
  const { supplier } = useSession();
  const [data, setData] = useState<{ product: Product; skus: Sku[] } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [estimate, setEstimate] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>((location.state as { error?: string } | null)?.error ?? null);
  const [stamping, setStamping] = useState(false);
  const [more, setMore] = useState<File[]>([]);
  const [moreText, setMoreText] = useState("");
  const [working, setWorking] = useState(false);

  const load = useCallback(async () => {
    try {
      const d = await query<{ product: Product; skus: Sku[] }>("product.get", { productId });
      setData(d);
      if (d.product.status === "draft" || d.product.status === "rejected") setPreview(await query<Preview>("product.attestationPreview", { productId }));
      const est: Record<string, string> = {};
      for (const s of d.skus) {
        if (s.cost && !s.price) {
          const q = await query<{ priceUsd: string }>("pricing.quote", { costUsd: s.cost.costUsd, variableFeeBps: 290 }).catch(() => null);
          if (q) est[s.id] = q.priceUsd;
        }
      }
      setEstimate(est);
    } catch (e) {
      setError(explain(e));
    }
  }, [productId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function attest() {
    if (!preview) return;
    setStamping(true);
    setError(null);
    try {
      await command("product.attest", { productId, contentHash: preview.contentHash });
      setTimeout(() => void load(), 900);
    } catch (e) {
      setStamping(false);
      setError(explain(e));
    }
  }

  // 下架先在页面里确认（不用浏览器弹窗：弹窗可能被屏蔽，点了没反应）
  const [confirmDelist, setConfirmDelist] = useState(false);
  async function toggleListing(listed: boolean) {
    setConfirmDelist(false);
    setWorking(true);
    setError(null);
    try {
      await command(listed ? "product.delist" : "product.relist", { productId });
      await load();
    } catch (e) {
      setError(explain(e));
    } finally {
      setWorking(false);
    }
  }

  async function addMore() {
    setWorking(true);
    setError(null);
    try {
      await sendMaterials(productId, more, moreText, () => {});
      setMore([]);
      setMoreText("");
      await load();
    } catch (e) {
      setError(explain(e));
    } finally {
      setWorking(false);
    }
  }

  if (!data) return <p className="muted">{error ?? "正在打开…"}</p>;
  const { product, skus } = data;
  const st = PRODUCT_STATUS[product.status] ?? { text: product.status, tone: "" };
  const editable = product.status === "draft" || product.status === "rejected";
  const missing = preview?.missing ?? [];
  const images = product.media.filter((m) => m.role === "image");

  return (
    <>
      <div className="page-head">
        <Link to="/">← 商品</Link>
        <span className={`status ${st.tone}`}>{st.text}</span>
      </div>
      {product.status === "rejected" && product.rejection && <p className="notice">未通过原因：{product.rejection.note ?? product.rejection.reasonCode}</p>}
      {product.status === "attested" && <p className="notice ok">已盖章提交，平台审核后自动上架。</p>}
      {(product.status === "approved" || product.status === "delisted") && (
        <p className="notice">
          {product.status === "approved" ? "正在销售。暂时不想卖可以下架，随时能重新上架。" : "已下架，买家看不到。内容没改过的话可以直接重新上架。"}{" "}
          {confirmDelist ? (
            <>
              下架后买家看不到这件商品，也不能下单；已经下的订单照常发货。{" "}
              <button type="button" disabled={working} onClick={() => void toggleListing(true)}>
                确定下架
              </button>{" "}
              <button type="button" className="quiet" disabled={working} onClick={() => setConfirmDelist(false)}>
                取消
              </button>
            </>
          ) : (
            <button type="button" className="quiet" disabled={working} onClick={() => (product.status === "approved" ? setConfirmDelist(true) : void toggleListing(false))}>
              {product.status === "approved" ? "下架" : "重新上架"}
            </button>
          )}
        </p>
      )}
      {error && <p className="error" role="alert">{error}</p>}

      <article className="slip">
        <p className="slip-title">商品确认单</p>
        {images.length > 0 && (
          <div className="thumbs" style={{ marginBottom: "0.75rem" }}>
            {images.slice(0, 8).map((m) => (
              <Photo key={m.mediaId} sha={m.sha256} />
            ))}
          </div>
        )}
        <dl className="langs">
          <div className="line">
            <dt>名称</dt>
            <dd>
              {LANGS.filter(([k]) => product.title[k]).map(([k, name]) => (
                <span key={k} lang={k} dir={k === "ar" ? "rtl" : undefined} title={name}>
                  {product.title[k]}
                </span>
              ))}
            </dd>
          </div>
          <div className="line">
            <dt>介绍</dt>
            <dd>{product.description.zh ?? Object.values(product.description)[0]}</dd>
          </div>
        </dl>
        {skus.map((s, i) => (
          <dl key={s.id}>
            {skus.length > 1 && (
              <div className="line">
                <dt>规格 {i + 1}</dt>
                <dd>{Object.values(s.attributes).join(" / ") || "默认"}</dd>
              </div>
            )}
            {s.facts.map((f) => (
              <div className="line" key={f.key}>
                <dt>{FACT_NAMES[f.key] ?? f.key.replace(/^x:/, "")}</dt>
                <dd>
                  <span className={PROV_CLASS[f.provenance] ?? ""}>{factValue(f)}</span>
                </dd>
              </div>
            ))}
            {s.cost && (
              <>
                <div className="line">
                  <dt>出厂价</dt>
                  <dd>
                    ¥{Number(s.cost.amount).toFixed(2)}，{s.cost.moq} 件起订，{s.cost.leadTimeDays} 天发货
                  </dd>
                </div>
                <div className="line">
                  <dt>买家售价</dt>
                  <dd>
                    {s.price ? (
                      <>
                        {usd(s.price.priceUsd)}
                        <span className="muted small">（出厂价 {usd(s.price.costUsd)} + 手续费 {usd(s.price.variableFeesUsd)} + 基金 {usd(s.price.fundReserveUsd)} + 经营预算 {usd(s.price.operatingBudgetUsd)}，平台利润 0）</span>
                      </>
                    ) : estimate[s.id] ? (
                      <>
                        约 {usd(estimate[s.id]!)} <span className="muted small">按今天汇率估算，以审核通过时为准</span>
                      </>
                    ) : (
                      "—"
                    )}
                  </dd>
                </div>
              </>
            )}
          </dl>
        ))}
        <p className="legend">
          <span className="p-ai">虚线：整理助手识别，等你确认</span>
          <span className="p-sup">实线：你已确认</span>
          <span className="p-ev">红点：有检测报告等证据</span>
        </p>

        {editable && (
          <div className="seal-area">
            <p className="small muted" style={{ maxWidth: "22rem" }}>
              {missing.length > 0 ? `还缺：${missing.map(missingText).join("、")}。在下面补充素材后重新整理。` : "请逐项核对。盖章即确认以上内容真实，买家会看到你的确认记录。"}
            </p>
            {stamping ? (
              <Seal name={supplier?.companyName ?? "商家"} stamping />
            ) : (
              <button className="stamp" onClick={attest} disabled={missing.length > 0 || supplier?.status !== "approved"}>
                盖章确认
              </button>
            )}
          </div>
        )}
        {editable && supplier?.status !== "approved" && missing.length === 0 && <p className="small muted">公司资料审核通过后才能盖章。</p>}
        {!editable && product.status !== "draft" && (
          <div className="seal-area">
            <span />
            <Seal name={supplier?.companyName ?? "商家"} />
          </div>
        )}
      </article>

      {editable && (
        <section className="stack" style={{ marginTop: "2rem" }}>
          <h2>补充素材</h2>
          <p className="muted">哪里不对或缺了什么，拍照或写一句补充，整理助手会重新整理。</p>
          <MaterialDrop files={more} onChange={setMore} disabled={working} />
          <textarea aria-label="补充说明" placeholder="例如：重量是 1.2 公斤；颜色有原木色和深棕色" value={moreText} onChange={(e) => setMoreText(e.target.value)} disabled={working} />
          <button className="quiet wide" onClick={addMore} disabled={working || (more.length === 0 && !moreText.trim())}>
            {working ? "正在重新整理…" : "补充并重新整理"}
          </button>
        </section>
      )}
    </>
  );
}
