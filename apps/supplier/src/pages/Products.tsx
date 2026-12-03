import { useEffect, useState } from "react";
import { Link } from "react-router";
import { explain, query } from "../api";
import { PRODUCT_STATUS } from "../labels";
import { useSession } from "../session";

type Item = { productId: string; status: string; title: Record<string, string>; category: string };

export function Products() {
  const { supplier } = useSession();
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    query<{ items: Item[] }>("product.listMine", { supplierId: supplier!.supplierId }).then((r) => setItems(r.items), (e) => setError(explain(e)));
  }, [supplier]);

  return (
    <>
      <div className="page-head">
        <h1>商品</h1>
        <Link className="button" to="/products/new">
          上新商品
        </Link>
      </div>
      {error && <p className="error">{error}</p>}
      {items && items.length === 0 && (
        <div className="empty">
          <p>还没有商品。拍几张照片、说一句价格和起订量，整理助手会帮你写好四种语言的介绍。</p>
          <Link className="button" to="/products/new">
            上新第一个商品
          </Link>
        </div>
      )}
      {items && items.length > 0 && (
        <ul className="list">
          {items.map((p) => {
            const st = PRODUCT_STATUS[p.status] ?? { text: p.status, tone: "" };
            return (
              <li key={p.productId}>
                <Link className="item" to={`/products/${p.productId}`}>
                  <span>{p.title.zh ?? p.title.en ?? Object.values(p.title)[0]}</span>
                  <span className={`status ${st.tone}`}>{st.text}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
