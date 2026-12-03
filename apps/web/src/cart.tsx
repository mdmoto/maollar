import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

/** 购物车只存在本机：规格、数量和展示用的标题图片；价格每次都向服务端重新报价 */
export type CartItem = { skuId: string; productId: string; supplierId: string; qty: number; moq: number; title: string; option: string | null; image: string | null; supplierName: string };
type Ctx = { items: CartItem[]; count: number; add(i: CartItem): void; setQty(skuId: string, qty: number): void; remove(skuId: string): void; clear(): void };
const Cart = createContext<Ctx | null>(null);
const KEY = "maollar.cart";

function load(): CartItem[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? (v as CartItem[]).filter((x) => x && typeof x.skuId === "string" && Number.isInteger(x.qty)) : [];
  } catch {
    return [];
  }
}

export function CartProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<CartItem[]>(load);
  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(items));
    } catch {
      /* 忽略 */
    }
  }, [items]);
  const add = useCallback(
    (i: CartItem) =>
      setItems((xs) => {
        const cur = xs.find((x) => x.skuId === i.skuId);
        return cur ? xs.map((x) => (x.skuId === i.skuId ? { ...x, qty: x.qty + i.qty } : x)) : [...xs, i];
      }),
    [],
  );
  const setQty = useCallback((skuId: string, qty: number) => setItems((xs) => xs.map((x) => (x.skuId === skuId ? { ...x, qty: Math.max(1, Math.min(100000, Math.round(qty))) } : x))), []);
  const remove = useCallback((skuId: string) => setItems((xs) => xs.filter((x) => x.skuId !== skuId)), []);
  const clear = useCallback(() => setItems([]), []);
  const value = useMemo(() => ({ items, count: items.reduce((n, x) => n + x.qty, 0), add, setQty, remove, clear }), [items, add, setQty, remove, clear]);
  return <Cart.Provider value={value}>{children}</Cart.Provider>;
}

export function useCart() {
  const c = useContext(Cart);
  if (!c) throw new Error("CartProvider missing");
  return c;
}
