import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { ApiError, query, type Market } from "./api";
import { ar, en, th, type MessageKey } from "./messages";

export type Lang = "en" | "th" | "ar";
export const LANGS: Lang[] = ["en", "th", "ar"];
const DICT = { en, th, ar } as const;
/** 阿拉伯语用西文数字（沙特电商通行做法） */
const LOCALE: Record<Lang, string> = { en: "en-US", th: "th-TH", ar: "ar-SA-u-nu-latn" };

function stored<T extends string>(key: string, ok: readonly T[]): T | null {
  try {
    const v = localStorage.getItem(key);
    return v && (ok as readonly string[]).includes(v) ? (v as T) : null;
  } catch {
    return null;
  }
}
function store(key: string, v: string) {
  try {
    localStorage.setItem(key, v);
  } catch {
    /* 存不下就只在本次访问有效 */
  }
}

function initialLang(): Lang {
  const s = stored<Lang>("maollar.lang", LANGS);
  if (s) return s;
  const nav = (typeof navigator !== "undefined" ? navigator.language : "en").slice(0, 2);
  return (LANGS as string[]).includes(nav) ? (nav as Lang) : "en";
}
const DEFAULT_MARKET: Record<Lang, Market> = { en: "US", th: "TH", ar: "SA" };

/** 可以选的显示货币（只是折算显示，结账按美元收）；和接口 fx.displayRates 的币种一致 */
export const CURRENCIES = ["USD", "THB", "SAR", "AED", "EUR", "GBP", "CNY"] as const;
export type Currency = (typeof CURRENCIES)[number];
const DEFAULT_CURRENCY: Record<Market, Currency> = { US: "USD", TH: "THB", SA: "SAR" };
type Fx = { currency: Currency; rate: number; source: string | null; at: string | null };

type Ctx = {
  lang: Lang;
  dir: "ltr" | "rtl";
  setLang(l: Lang): void;
  market: Market;
  setMarket(m: Market): void;
  t(key: MessageKey, vars?: Record<string, string | number>): string;
  /** 显示货币：买家选的，没选过就跟着收货国家 */
  currency: Currency;
  setCurrency(c: Currency): void;
  /** 金额显示：美元金额按展示汇率折成当前货币（选美元或还没拿到汇率时显示美元） */
  usd(amount: string | number, opts?: { exact?: boolean }): string;
  /** 实际收款金额：永远显示美元（订单、结账按钮） */
  charged(amount: string | number): string;
  /** 正在折算时的汇率说明；显示美元时为 null */
  fx: Fx | null;
  num(n: number, digits?: number): string;
  date(iso: string): string;
  pct(bps: number): string;
  explain(e: unknown): string;
};
const I18n = createContext<Ctx | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(initialLang);
  const [market, setMarketState] = useState<Market>(() => stored<Market>("maollar.market", ["US", "TH", "SA"]) ?? DEFAULT_MARKET[initialLang()]);
  const dir = lang === "ar" ? "rtl" : "ltr";
  const [chosenCurrency, setChosenCurrency] = useState<Currency | null>(() => stored<Currency>("maollar.currency", CURRENCIES));
  const currency = chosenCurrency ?? DEFAULT_CURRENCY[market];
  const [rates, setRates] = useState<{ rates: Record<string, string>; source: string | null; at: string | null } | null>(null);
  useEffect(() => {
    query<{ rates: Record<string, string>; source: string | null; at: string | null }>("fx.displayRates")
      .then(setRates)
      .catch(() => setRates(null));
  }, []);
  const setCurrency = useCallback((c: Currency) => {
    store("maollar.currency", c);
    setChosenCurrency(c);
  }, []);

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = dir;
  }, [lang, dir]);

  const setLang = useCallback((l: Lang) => {
    store("maollar.lang", l);
    setLangState(l);
  }, []);
  const setMarket = useCallback((m: Market) => {
    store("maollar.market", m);
    setMarketState(m);
  }, []);

  const value = useMemo<Ctx>(() => {
    const locale = LOCALE[lang];
    const money = new Intl.NumberFormat(locale, { style: "currency", currency: "USD" });
    const exact = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", minimumFractionDigits: 4, maximumFractionDigits: 8 });
    const rate = currency === "USD" ? null : Number(rates?.rates[currency] ?? NaN);
    const fx: Fx | null = rate && Number.isFinite(rate) && rate > 0 ? { currency, rate, source: rates?.source ?? null, at: rates?.at ?? null } : null;
    const local = fx ? new Intl.NumberFormat(locale, { style: "currency", currency: fx.currency }) : null;
    const localExact = fx ? new Intl.NumberFormat(locale, { style: "currency", currency: fx.currency, minimumFractionDigits: 4, maximumFractionDigits: 8 }) : null;
    const isolate = (s: string) => (lang === "ar" ? `\u2066${s}\u2069` : s);
    const t: Ctx["t"] = (key, vars) => {
      let s: string = DICT[lang][key] ?? en[key] ?? key;
      // 阿拉伯语里插入的名称、数字用 FSI…PDI 隔离，拉丁文公司名和单位不会被打乱
      if (vars) for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, lang === "ar" ? `\u2068${v}\u2069` : String(v));
      return s;
    };
    return {
      lang,
      dir,
      setLang,
      market,
      setMarket,
      t,
      currency,
      setCurrency,
      fx,
      // 阿拉伯语里金额用 LRI…PDI 隔离，避免 "US$ 3.04" 被双向排版拆开
      usd: (a, o) => {
        if (fx && local && localExact) return isolate((o?.exact ? localExact : local).format(Number(a) * fx.rate));
        return isolate((o?.exact ? exact : money).format(Number(a)));
      },
      charged: (a) => isolate(money.format(Number(a))),
      num: (n, d = 0) => new Intl.NumberFormat(locale, { maximumFractionDigits: d }).format(n),
      date: (iso) => new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric" }).format(new Date(iso)),
      pct: (bps) => new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 }).format(bps / 10000),
      explain: (e) => {
        const code = e instanceof ApiError ? e.code : "ERROR";
        const key = `error.${code}` as MessageKey;
        return key in en ? t(key) : t("error.generic", { code });
      },
    };
  }, [lang, dir, market, setLang, setMarket, currency, setCurrency, rates]);

  return <I18n.Provider value={value}>{children}</I18n.Provider>;
}

export function useI18n() {
  const c = useContext(I18n);
  if (!c) throw new Error("I18nProvider missing");
  return c;
}
