import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { ApiError, type Market } from "./api";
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

type Ctx = {
  lang: Lang;
  dir: "ltr" | "rtl";
  setLang(l: Lang): void;
  market: Market;
  setMarket(m: Market): void;
  t(key: MessageKey, vars?: Record<string, string | number>): string;
  usd(amount: string | number, opts?: { exact?: boolean }): string;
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
      // 阿拉伯语里金额用 LRI…PDI 隔离，避免 "US$ 3.04" 被双向排版拆开
      usd: (a, o) => {
        const s = (o?.exact ? exact : money).format(Number(a));
        return lang === "ar" ? `\u2066${s}\u2069` : s;
      },
      num: (n, d = 0) => new Intl.NumberFormat(locale, { maximumFractionDigits: d }).format(n),
      date: (iso) => new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric" }).format(new Date(iso)),
      pct: (bps) => new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 }).format(bps / 10000),
      explain: (e) => {
        const code = e instanceof ApiError ? e.code : "ERROR";
        const key = `error.${code}` as MessageKey;
        return key in en ? t(key) : t("error.generic", { code });
      },
    };
  }, [lang, dir, market, setLang, setMarket]);

  return <I18n.Provider value={value}>{children}</I18n.Provider>;
}

export function useI18n() {
  const c = useContext(I18n);
  if (!c) throw new Error("I18nProvider missing");
  return c;
}
