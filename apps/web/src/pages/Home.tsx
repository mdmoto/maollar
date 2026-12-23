import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { query, type CatalogItem, type Product } from "../api";
import { Feed } from "../components/Feed";
import { Receipt } from "../components/Receipt";
import { allocateCents } from "../format";
import { useI18n } from "../i18n";
import type { MessageKey } from "../messages";

const CATEGORIES = ["home.kitchen", "home.decor", "home.textiles", "home.storage", "home.bath", "fashion", "office", "sports", "kids", "pets", "garden"] as const;

export function Home() {
  const { t, lang, usd } = useI18n();
  const [params, setParams] = useSearchParams();
  const q = params.get("q")?.trim() || undefined;
  const category = params.get("c") || undefined;
  const [example, setExample] = useState<Product | null>(null);

  // 首屏用一件真实在售商品的价格拆分说明定价方式
  useEffect(() => {
    if (q) return;
    void query<{ items: CatalogItem[] }>("catalog.search", { lang, limit: 1 })
      .then((r) => (r.items[0] ? query<Product>("catalog.getProduct", { productId: r.items[0].productId, lang }) : null))
      .then(setExample, () => setExample(null));
  }, [q, lang]);

  const priced = example?.skus.find((s) => s.price);
  const chip = (c: string | undefined) => {
    const p = new URLSearchParams(params);
    if (c) p.set("c", c);
    else p.delete("c");
    setParams(p, { replace: true });
  };

  return (
    <>
      {!q && (
        <section className="hero">
          <div>
            <h1>{t("home.title")}</h1>
            <p className="lede">{t("home.lede")}</p>
          </div>
          {example && priced?.price && (
            <Link to={`/p/${example.productId}`} className="example-compact">
              {example.media[0] && <img src={example.media[0].url} alt="" />}
              <span>
                <strong>{example.title}</strong>
                <span className="xs num">
                  {(() => {
                    const pr = priced.price;
                    const rest = (Number(pr.variableFeesUsd) + Number(pr.fixedFeesUsd) + Number(pr.fundReserveUsd) + Number(pr.operatingBudgetUsd)).toFixed(8);
                    const [cost, other] = allocateCents([pr.costUsd, rest], pr.priceUsd);
                    return t("home.compact", { cost: usd(cost!), other: usd(other!), profit: usd(0), price: usd(pr.priceUsd) });
                  })()}
                </span>
              </span>
            </Link>
          )}
          {example && priced?.price && (
            <div className="example">
              <p className="xs muted">{t("home.example")}</p>
              <Link to={`/p/${example.productId}`} className="example-head">
                {example.media[0] && <img src={example.media[0].url} alt="" />}
                <strong>{example.title}</strong>
              </Link>
              <Receipt price={priced.price} title={false} />
            </div>
          )}
        </section>
      )}

      <div className="section-head">
        <h2>{q ? t("home.results", { q }) : t("home.all")}</h2>
        {q && <Link to="/">{t("home.clear")}</Link>}
      </div>
      <div className="chips" aria-label={t("home.all")}>
        {[undefined, ...CATEGORIES].map((c) => (
          <button key={c ?? "all"} type="button" aria-pressed={category === c} className="chip" onClick={() => chip(c)}>
            {c ? t(`cat.${c}` as MessageKey) : t("cat.all")}
          </button>
        ))}
      </div>
      <Feed q={q} category={category} />
    </>
  );
}
