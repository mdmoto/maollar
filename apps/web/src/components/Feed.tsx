import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { query, type CatalogItem } from "../api";
import { place, sized } from "../format";
import { useI18n } from "../i18n";
import { SealIcon } from "./Seal";

const PAGE = 24;

/**
 * 先知道每张图的宽高比再排版，避免图片加载后卡片跳动。接口给了宽高就直接用；
 * 早期上传、没有记录宽高的图片才在浏览器里预读一次。
 */
function measure(items: CatalogItem[]): Promise<Record<string, number>> {
  return Promise.all(
    items.map(
      (i) =>
        new Promise<[string, number]>((resolve) => {
          if (!i.image) return resolve([i.productId, 1]);
          if (i.imageWidth && i.imageHeight) return resolve([i.productId, i.imageHeight / i.imageWidth]);
          const img = new Image();
          const done = (r: number) => resolve([i.productId, r]);
          const timer = setTimeout(() => done(1), 2500);
          img.onload = () => (clearTimeout(timer), done(img.naturalHeight / img.naturalWidth || 1));
          img.onerror = () => (clearTimeout(timer), done(1));
          img.src = sized(i.image, 480);
        }),
    ),
  ).then(Object.fromEntries);
}

function layout(items: CatalogItem[], ratios: Record<string, number>, cols: number) {
  const out: CatalogItem[][] = Array.from({ length: cols }, () => []);
  const heights = new Array<number>(cols).fill(0);
  for (const i of items) {
    const c = heights.indexOf(Math.min(...heights));
    out[c]!.push(i);
    heights[c]! += (ratios[i.productId] ?? 1) + 0.42;
  }
  return out;
}

function useColumns(ref: React.RefObject<HTMLElement | null>) {
  const [cols, setCols] = useState(2);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setCols(Math.max(2, Math.min(5, Math.floor(e!.contentRect.width / 230)))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return cols;
}

type SearchResult = { items: CatalogItem[]; next: string | null; approximate?: boolean; related?: CatalogItem[] };

/**
 * 瀑布流：按顺序放进当前最矮的一列；滚到底自动加载下一页。
 * 有搜索词时按相关度排序；结果少时下面接"相关商品"。relatedTo：商品详情页的相关商品。
 */
export function Feed({ q, category, relatedTo, limit }: { q?: string | undefined; category?: string | undefined; relatedTo?: string; limit?: number }) {
  const { t, lang, usd, explain } = useI18n();
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [ratios, setRatios] = useState<Record<string, number>>({});
  const [next, setNext] = useState<string | null | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [approximate, setApproximate] = useState(false);
  const [related, setRelated] = useState<CatalogItem[]>([]);
  const box = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const cols = useColumns(box);
  const key = `${q ?? ""}|${category ?? ""}|${relatedTo ?? ""}|${lang}`;
  const gen = useRef(0);

  async function load(after?: string) {
    const g = gen.current;
    setLoading(true);
    setError(null);
    try {
      const r: SearchResult = relatedTo
        ? { ...(await query<{ items: CatalogItem[] }>("catalog.related", { productId: relatedTo, lang, limit: limit ?? 12 })), next: null }
        : await query<SearchResult>("catalog.search", { q, category, lang, limit: limit ?? PAGE, after });
      const list = r.items;
      const extra = r.related ?? [];
      const m = await measure([...list, ...extra]);
      if (g !== gen.current) return;
      setRatios((x) => ({ ...x, ...m }));
      setItems((x) => (after ? [...x, ...list] : list));
      if (!after) {
        setApproximate(Boolean(r.approximate));
        setRelated(extra);
      }
      setNext(limit ? null : r.next);
    } catch (e) {
      if (g === gen.current) setError(explain(e));
    } finally {
      if (g === gen.current) setLoading(false);
    }
  }

  useEffect(() => {
    gen.current++;
    setItems([]);
    setRelated([]);
    setApproximate(false);
    setNext(undefined);
    void load();
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = sentinel.current;
    if (!el || !next) return;
    const io = new IntersectionObserver(([e]) => e?.isIntersecting && !loading && void load(next), { rootMargin: "600px" });
    io.observe(el);
    return () => io.disconnect();
  }, [next, loading]); // eslint-disable-line react-hooks/exhaustive-deps

  const columns = useMemo(() => layout(items, ratios, cols), [items, ratios, cols]);
  const relatedColumns = useMemo(() => layout(related, ratios, cols), [related, ratios, cols]);
  const tiles = (cs: CatalogItem[][]) => (
    <div className="masonry" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
      {cs.map((col, ci) => (
        <ul key={ci}>
          {col.map((p) => (
            <li key={p.productId}>
              <Link className="tile" to={`/p/${p.productId}`}>
                <div className="photo" style={{ aspectRatio: `1 / ${ratios[p.productId] ?? 1}` }}>
                  {p.image && <img src={sized(p.image, 480)} alt="" loading="lazy" />}
                </div>
                <div className="tile-body">
                  <span className="title">{p.title}</span>
                  {p.fromPriceUsd && (
                    <span className="price num">
                      {p.skuCount > 1 && <span className="xs muted">{t("card.fromShort")} </span>}
                      {usd(p.fromPriceUsd)}
                    </span>
                  )}
                  <span className="origin">
                    <span title={t("card.sealed")} style={{ display: "inline-flex" }}>
                      <SealIcon size={14} />
                    </span>
                    {place(p.location, t, lang)}
                  </span>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      ))}
    </div>
  );

  return (
    <div ref={box}>
      {error && <p className="error">{error}</p>}
      {items.length === 0 && loading && <p className="muted">{t("loading")}</p>}
      {items.length === 0 && !loading && next !== undefined && !error && !relatedTo && (
        <div className="empty">
          <p>{t("home.none", { q: q ?? "" })}</p>
          <Link className="button quiet" to="/">
            {t("home.clear")}
          </Link>
        </div>
      )}
      {approximate && items.length > 0 && <p className="muted small search-note">{t("search.approximate", { q: q ?? "" })}</p>}
      {tiles(columns)}
      <div ref={sentinel} aria-hidden="true" style={{ height: 1 }} />
      {items.length > 0 && loading && <p className="muted small" style={{ textAlign: "center", padding: "1rem" }}>{t("loading")}</p>}
      {related.length > 0 && !next && (
        <section className="related">
          <h3>{items.length ? t("search.related") : t("search.closest")}</h3>
          {tiles(relatedColumns)}
        </section>
      )}
    </div>
  );
}
