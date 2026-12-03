import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { query, type CatalogItem, type Product } from "../api";
import { Receipt } from "../components/Receipt";
import { useI18n } from "../i18n";

export function Home() {
  const { t, lang, usd, explain } = useI18n();
  const [params] = useSearchParams();
  const q = params.get("q")?.trim() || undefined;
  const [items, setItems] = useState<CatalogItem[] | null>(null);
  const [example, setExample] = useState<Product | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setItems(null);
    setError(null);
    query<{ items: CatalogItem[] }>("catalog.search", { q, lang, limit: 48 }).then(
      (r) => setItems(r.items),
      (e) => setError(explain(e)),
    );
  }, [q, lang]); // eslint-disable-line react-hooks/exhaustive-deps

  // 首屏用一件真实在售商品的价格拆分说明定价方式
  useEffect(() => {
    if (q || !items?.length) return;
    const first = items.find((i) => i.fromPriceUsd) ?? items[0]!;
    query<Product>("catalog.getProduct", { productId: first.productId, lang }).then(setExample, () => setExample(null));
  }, [items, q, lang]);

  const priced = example?.skus.find((s) => s.price);
  return (
    <>
      {!q && (
        <section className="hero">
          <div>
            <h1>{t("home.title")}</h1>
            <p className="lede">{t("home.lede")}</p>
          </div>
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
      {error && <p className="error">{error}</p>}
      {!items && !error && <p className="muted">{t("loading")}</p>}
      {items && items.length === 0 && (
        <div className="empty">
          <p>{q ? t("home.none", { q }) : t("home.none", { q: "" })}</p>
          <Link className="button quiet" to="/">
            {t("home.clear")}
          </Link>
        </div>
      )}
      {items && items.length > 0 && (
        <ul className="grid">
          {items.map((p) => (
            <li key={p.productId}>
              <Link className="card" to={`/p/${p.productId}`}>
                <div className="photo">{p.image && <img src={p.image} alt="" loading="lazy" />}</div>
                <span className="title">{p.title}</span>
                <span>
                  {p.fromPriceUsd && <span className="price num">{p.skuCount > 1 ? t("card.from", { price: usd(p.fromPriceUsd) }) : usd(p.fromPriceUsd)}</span>}
                  {p.skuCount > 1 && <span className="xs muted"> · {t("card.variants", { n: p.skuCount })}</span>}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
