import { useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { API_BASE, ApiError, query, type Estimate, type Product } from "../api";
import { useCart } from "../cart";
import { Feed } from "../components/Feed";
import { Receipt } from "../components/Receipt";
import { SealIcon } from "../components/Seal";
import { Stepper } from "../components/Stepper";
import { factName, factValue, optionLabel, place, sized } from "../format";
import { useI18n } from "../i18n";
import type { MessageKey } from "../messages";

const PROV: Record<string, string> = { ai_inferred: "p-ai", evidence_backed: "p-ev" };

export function ProductPage() {
  const { productId = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const { t, lang, usd, date, market, num, explain } = useI18n();
  const cart = useCart();
  const [p, setP] = useState<Product | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [photo, setPhoto] = useState(0);
  const [qty, setQty] = useState(1);
  const [added, setAdded] = useState(false);
  const [estimate, setEstimate] = useState<Estimate | null | undefined>(undefined);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setError(null);
    query<Product>("catalog.getProduct", { productId, lang }).then(setP, setError);
  }, [productId, lang]); // eslint-disable-line react-hooks/exhaustive-deps

  const skus = p?.skus.filter((s) => s.price) ?? [];
  const sku = skus.find((s) => s.skuId === params.get("sku")) ?? skus[0];
  const moq = sku?.moq ?? 1;
  useEffect(() => {
    setQty((q) => Math.max(q, moq));
  }, [moq]);

  // 发往当前国家的大致运费
  useEffect(() => {
    if (!sku) return;
    setEstimate(undefined);
    query<{ estimates: Estimate[] }>("catalog.shippingEstimate", { skuId: sku.skuId, market }).then(
      (r) => setEstimate(r.estimates.find((e) => e.market === market) ?? null),
      () => setEstimate(null),
    );
  }, [sku?.skuId, market]); // eslint-disable-line react-hooks/exhaustive-deps

  // 结构化数据给搜索引擎和 AI 读
  useEffect(() => {
    if (!p) return;
    const el = document.createElement("script");
    el.type = "application/ld+json";
    el.textContent = JSON.stringify(p.jsonLd);
    document.head.appendChild(el);
    document.title = `${p.title} · MaoMall`;
    return () => {
      el.remove();
      document.title = "MaoMall 猫楽商城";
    };
  }, [p]);

  const images = useMemo(() => p?.media.filter((m) => m.role === "image") ?? [], [p]);
  // 选规格时跳到这个规格的第一张图
  useEffect(() => {
    const i = images.findIndex((m) => sku?.mediaIds.includes(m.mediaId));
    if (i >= 0) setPhoto(i);
  }, [sku?.skuId, images]); // eslint-disable-line react-hooks/exhaustive-deps

  if (error) return <p className={error instanceof ApiError && error.code === "NOT_FOUND" ? "" : "error"}>{error instanceof ApiError && error.code === "NOT_FOUND" ? t("product.notFound") : explain(error)}</p>;
  if (!p) return <p className="muted">{t("loading")}</p>;
  if (!sku?.price) return <p>{t("product.notFound")}</p>;

  const price = sku.price;
  const factLabels = (keys: string[]) => keys.map((k) => factName(k, t)).join(", ");

  function add() {
    cart.add({
      skuId: sku!.skuId,
      productId: p!.productId,
      supplierId: p!.supplier.supplierId,
      qty,
      moq,
      title: p!.title,
      option: optionLabel(sku!),
      image: (images.find((m) => sku!.mediaIds.includes(m.mediaId)) ?? images[0])?.url ?? null,
      supplierName: p!.supplier.name,
    });
    setAdded(true);
  }

  async function copyId() {
    try {
      await navigator.clipboard.writeText(p!.productId);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* 剪贴板不可用时用户可以手动选中 */
    }
  }

  return (
    <>
      <Link to="/" className="crumb">
        {lang === "ar" ? "→" : "←"} {t("home.all")}
      </Link>
      <div className="product">
        <div className="gallery">
          <div className="main-photo">{images[photo] && <img src={sized(images[photo]!.url, 1200)} alt={p.title} />}</div>
          {images.length > 1 && (
            <div className="strip">
              {images.map((m, i) => (
                <button key={m.mediaId} type="button" aria-current={i === photo} aria-label={`${i + 1} / ${images.length}`} onClick={() => setPhoto(i)}>
                  <img src={sized(m.url, 480)} alt="" />
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="info">
          <div>
            <h1>{p.title}</h1>
            <p className="maker">
              {t("product.by", { name: p.supplier.name })} · {place(p.supplier.location, t, lang)}
            </p>
          </div>
          <p className="big-price">{usd(price.priceUsd)}</p>

          {skus.length > 1 && (
            <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
              <legend className="small muted" style={{ marginBlockEnd: "0.4rem" }}>
                {t("product.option")}
              </legend>
              <div className="options">
                {skus.map((s) => (
                  <label key={s.skuId}>
                    <input
                      type="radio"
                      name="sku"
                      checked={s.skuId === sku.skuId}
                      onChange={() => {
                        setParams({ sku: s.skuId }, { replace: true });
                        setAdded(false);
                      }}
                    />
                    {(() => {
                      // 有自己图片的规格显示一个小图，颜色多的时候好挑
                      const img = images.find((m) => s.mediaIds.includes(m.mediaId));
                      return img && skus.length > 2 ? <img className="swatch" src={sized(img.url, 480)} alt="" width="28" height="28" /> : null;
                    })()}
                    {optionLabel(s)}
                    <span className="xs muted num">{usd(s.price!.priceUsd)}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          <div className="buy">
            <div>
              <label htmlFor="qty">{t("product.qty")}</label>
              <Stepper id="qty" value={qty} min={moq} onChange={(n) => (setQty(n), setAdded(false))} />
            </div>
            <button type="button" onClick={add}>
              {t("product.add")}
            </button>
          </div>
          {added && (
            <p className="banner ok small" role="status">
              {t("product.added")} <Link to="/cart">{t("product.viewCart")}</Link>
            </p>
          )}
          <p className="small muted">
            {moq > 1 && <>{t("product.moq", { n: num(moq) })} · </>}
            {sku.leadTimeDays !== null && t("product.lead", { n: num(sku.leadTimeDays) })}
          </p>

          <section className="ship" aria-live="polite">
            <h2>{t("ship.title", { country: t(`market.${market}` as MessageKey) })}</h2>
            {estimate === undefined ? (
              <p className="muted">{t("loading")}</p>
            ) : estimate === null ? (
              <p>{t("ship.none", { country: t(`market.${market}` as MessageKey) })}</p>
            ) : (
              <>
                <p>
                  {/* 平台物流有很多条线路，这里显示最便宜那条；更快的线路在购物车里选 */}
                  <span className="num">
                    {estimate.mode === "platform" && estimate.routes > 1
                      ? t("ship.from", { min: usd(estimate.minUsd) })
                      : t("ship.estimate", { min: usd(estimate.minUsd), max: usd(estimate.maxUsd) })}
                  </span>
                  {" · "}
                  {t("ship.days", { min: num(estimate.etaDays.min), max: num(estimate.etaDays.max) })}
                </p>
                <p className="muted xs">
                  {estimate.mode === "platform" && estimate.routes > 1 && `${t("ship.faster")} `}
                  {estimate.estimated ? t("ship.reference") : t("ship.exact")} {t("ship.duties")}
                </p>
              </>
            )}
          </section>

          <Receipt
            price={price}
            shipping={estimate ? { priceUsd: estimate.minUsd, country: t(`market.${market}` as MessageKey), mode: estimate.mode, estimated: estimate.estimated } : null}
          />

          {p.attestation && (
            <div className="sealed">
              <SealIcon />
              <div>
                <p>{t("product.sealed", { name: p.supplier.name, date: date(p.attestation.at) })}</p>
                <p className="muted">{t("product.sealedNote", { seq: p.attestation.seq })}</p>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="below">
        <section>
          <h2>{t("product.details")}</h2>
          <p style={{ marginBlock: "0.75rem 0.5rem", maxWidth: "38rem" }}>{p.description}</p>
          <dl className="facts">
            {sku.facts.map((f) => (
              <div key={f.key}>
                <dt>{factName(f.key, t)}</dt>
                <dd>
                  <bdi className={PROV[f.provenance] ?? ""}>{factValue(f, t)}</bdi>
                </dd>
              </div>
            ))}
          </dl>
          <p className="legend">
            <span>{t("prov.supplier_declared")}</span>
            <span className="p-ev">{t("prov.evidence_backed")}</span>
            <span className="p-ai">{t("prov.ai_inferred")}</span>
          </p>
          {sku.evidence.length > 0 && (
            <div style={{ marginBlockStart: "1.25rem" }}>
              <h3>{t("product.evidence")}</h3>
              <ul className="small" style={{ paddingInlineStart: "1.2rem", marginBlock: "0.5rem 0" }}>
                {sku.evidence.map((e) => (
                  <li key={e.evidenceId}>
                    <span className="p-ev">{t(`evidence.${e.kind}` as MessageKey)}</span>
                    <span className="muted"> — {t("evidence.supports", { facts: factLabels(e.factKeys) })}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>

        <aside className="agent" aria-labelledby="agent-h">
          <h2 id="agent-h" style={{ fontSize: "var(--t-m)" }}>
            {t("agent.title")}
          </h2>
          <p className="muted">{t("agent.body")}</p>
          <div className="id">
            <code>{p.productId}</code>
            <button type="button" className="quiet" onClick={() => void copyId()}>
              {copied ? t("agent.copied") : t("agent.copy")}
            </button>
          </div>
          <p className="small">
            <Link to="/assistants">{t("ai.title")}</Link>
          </p>
          <dl className="xs">
            <dt className="muted">{t("agent.mcp")}</dt>
            <dd dir="ltr">
              <code>{API_BASE}/mcp</code>
            </dd>
            <dt className="muted">{t("agent.openapi")}</dt>
            <dd dir="ltr">
              <a href={`${API_BASE}/v1/openapi.json`}>
                <code>{API_BASE}/v1/openapi.json</code>
              </a>
            </dd>
          </dl>
        </aside>
      </div>

      <section style={{ marginBlockStart: "3rem" }}>
        <div className="section-head">
          <h2>{t("product.more")}</h2>
        </div>
        <Feed relatedTo={p.productId} limit={12} />
      </section>
    </>
  );
}
