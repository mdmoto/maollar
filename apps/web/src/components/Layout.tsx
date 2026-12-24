import { useEffect } from "react";
import { Link, Outlet, useLocation } from "react-router";
import { SOURCE_URL, type Market } from "../api";
import { useCart } from "../cart";
import { LANGS, useI18n, type Lang, CURRENCIES, type Currency } from "../i18n";
import { en, th, ar } from "../messages";
import { useInstallPrompt } from "../install";
import { SearchBox } from "./SearchBox";
import { useSession } from "../session";

const LANG_NAMES: Record<Lang, string> = { en: en["lang.name"], th: th["lang.name"], ar: ar["lang.name"] };
const MARKETS: Market[] = ["US", "TH", "SA"];

/** 货币符号（฿、﷼、€…），选择框里和代码一起显示 */
function symbol(c: Currency, lang: string) {
  try {
    return new Intl.NumberFormat(lang, { style: "currency", currency: c, currencyDisplay: "narrowSymbol" }).formatToParts(0).find((p) => p.type === "currency")?.value ?? "";
  } catch {
    return "";
  }
}

export function Layout() {
  const { t, lang, setLang, market, setMarket, currency, setCurrency, fx, date, num } = useI18n();
  const { me } = useSession();
  const { count } = useCart();
  const { pathname } = useLocation();
  const install = useInstallPrompt();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);

  return (
    <>
      <header className="top">
        <div className="top-inner">
          <Link to="/" className="brand">
            <img src="/logo-64.png" alt="" width="36" height="36" />
            <span className="wordmark">
              <span className="en">MaoMall</span>
              <span className="zh">
                猫楽商城
              </span>
            </span>
          </Link>
          <SearchBox />
          <nav className="tools" aria-label="MaoMall">
            <label className="ship-label" htmlFor="ship-to">
              {t("nav.shipTo")}
            </label>
            <select id="ship-to" value={market} onChange={(e) => setMarket(e.target.value as Market)}>
              {MARKETS.map((m) => (
                <option key={m} value={m}>
                  {t(`market.${m}`)}
                </option>
              ))}
            </select>
            <label className="visually-hidden" htmlFor="currency">
              {t("nav.currency")}
            </label>
            <select id="currency" value={currency} onChange={(e) => setCurrency(e.target.value as Currency)}>
              {CURRENCIES.map((c) => (
                <option key={c} value={c}>
                  {c} {symbol(c, lang)}
                </option>
              ))}
            </select>
            <label className="visually-hidden" htmlFor="lang">
              {t("nav.language")}
            </label>
            <select id="lang" value={lang} onChange={(e) => setLang(e.target.value as Lang)}>
              {LANGS.map((l) => (
                <option key={l} value={l} lang={l}>
                  {LANG_NAMES[l]}
                </option>
              ))}
            </select>
          </nav>
          <div className="account">
            {install && (
              <button type="button" className="link install-link" onClick={install}>
                {t("nav.install")}
              </button>
            )}
            <Link to="/assistants" className="ai-link">
              {t("nav.assistants")}
            </Link>
            {me ? (
              <>
                <Link to="/orders">{t("nav.orders")}</Link>
                <Link to="/account">{t("nav.account")}</Link>
              </>
            ) : (
              <Link to="/signin">{t("nav.signIn")}</Link>
            )}
          </div>
          <Link to="/cart" className="cart-link" aria-label={`${t("nav.cart")} (${count})`}>
            {t("nav.cart")}
            {count > 0 && <span className="count">{count}</span>}
          </Link>
        </div>
      </header>
      <main>
        <Outlet />
      </main>
      <footer>
        <div className="inner">
          <span>{t("footer.price")}</span>
          {fx && (
            <span>
              {t("fx.note", { currency: fx.currency, rate: num(fx.rate, 4), date: fx.at ? date(fx.at) : "" })}{" "}
              {fx.source === "exchangerate-api" ? (
                <a href="https://www.exchangerate-api.com" rel="noopener">
                  {t("fx.byErApi")}
                </a>
              ) : fx.source === "openexchangerates" ? (
                t("fx.byOer")
              ) : null}
            </span>
          )}
          <span>
            {t("footer.source")} <a href={SOURCE_URL}>{t("footer.code")}</a>
            {" · "}
            <Link to="/app">{t("footer.app")}</Link>
            {" · "}
            <Link to="/privacy">{t("footer.privacy")}</Link>
            {" · "}
            <Link to="/terms">{t("footer.terms")}</Link>
            {" · "}
            {me ? <Link to="/orders">{t("nav.orders")}</Link> : <Link to="/signin">{t("nav.signIn")}</Link>}
          </span>
        </div>
      </footer>
    </>
  );
}
