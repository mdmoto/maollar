import { useEffect, useState } from "react";
import { ApiError, query, type Market, type Quote } from "./api";
import type { CartItem } from "./cart";

export type QuoteProblem = { kind: "noShip"; supplierId: string } | { kind: "moq"; skuId: string; moq: number } | { kind: "other"; error: unknown };

/** 按当前购物车和目的地向服务端报价；价格只信服务端 */
export function useQuote(items: CartItem[], market: Market) {
  const [quote, setQuote] = useState<Quote | null>(null);
  const [problem, setProblem] = useState<QuoteProblem | null>(null);
  const [loading, setLoading] = useState(false);
  const key = JSON.stringify(items.map((i) => [i.skuId, i.qty])) + market;
  useEffect(() => {
    if (!items.length) {
      setQuote(null);
      setProblem(null);
      return;
    }
    let live = true;
    setLoading(true);
    const t = setTimeout(() => {
      query<Quote>("orders.quote", { items: items.map((i) => ({ skuId: i.skuId, qty: i.qty })), market })
        .then((q) => {
          if (!live) return;
          setQuote(q);
          setProblem(null);
        })
        .catch((e: unknown) => {
          if (!live) return;
          setQuote(null);
          const d = (e instanceof ApiError ? e.detail : null) as { supplierId?: string; skuId?: string; moq?: number } | null;
          if (d?.supplierId) setProblem({ kind: "noShip", supplierId: d.supplierId });
          else if (d?.skuId && d.moq) setProblem({ kind: "moq", skuId: d.skuId, moq: Number(d.moq) });
          else setProblem({ kind: "other", error: e });
        })
        .finally(() => live && setLoading(false));
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return { quote, problem, loading };
}
