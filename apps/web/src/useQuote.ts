import { useCallback, useEffect, useState } from "react";
import { ApiError, query, type Market, type Quote } from "./api";
import type { CartItem } from "./cart";

export type QuoteProblem = { kind: "noShip"; supplierId: string } | { kind: "moq"; skuId: string; moq: number } | { kind: "other"; error: unknown };

const CHOICE_KEY = "maollar.delivery";
/** 买家选的配送线路：按"目的地:商家"记，购物车和结账页共用（只存在本次浏览） */
type Choice = Record<string, string>;
function readChoice(): Choice {
  try {
    return JSON.parse(sessionStorage.getItem(CHOICE_KEY) ?? "{}") as Choice;
  } catch {
    return {};
  }
}

export function useDeliveryChoice(market: Market) {
  const [choice, setChoice] = useState<Choice>(readChoice);
  const choose = useCallback(
    (supplierId: string, route: string) =>
      setChoice((c) => {
        const next = { ...c, [`${market}:${supplierId}`]: route };
        try {
          sessionStorage.setItem(CHOICE_KEY, JSON.stringify(next));
        } catch {
          /* 浏览器不让存时只在本页有效 */
        }
        return next;
      }),
    [market],
  );
  const picks = Object.entries(choice).flatMap(([k, route]) => (k.startsWith(`${market}:`) ? [{ supplierId: k.slice(market.length + 1), route }] : []));
  return { picks, choose };
}

/** 按当前购物车、目的地和选的线路向服务端报价；价格只信服务端 */
export function useQuote(items: CartItem[], market: Market, picks: { supplierId: string; route: string }[] = []) {
  const [quote, setQuote] = useState<Quote | null>(null);
  const [problem, setProblem] = useState<QuoteProblem | null>(null);
  const [loading, setLoading] = useState(false);
  const suppliers = new Set(items.map((i) => i.supplierId));
  const shipping = picks.filter((p) => suppliers.has(p.supplierId));
  const key = JSON.stringify([items.map((i) => [i.skuId, i.qty]), shipping]) + market;
  useEffect(() => {
    if (!items.length) {
      setQuote(null);
      setProblem(null);
      return;
    }
    let live = true;
    setLoading(true);
    const t = setTimeout(() => {
      query<Quote>("orders.quote", { items: items.map((i) => ({ skuId: i.skuId, qty: i.qty })), market, ...(shipping.length ? { shipping } : {}) })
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
