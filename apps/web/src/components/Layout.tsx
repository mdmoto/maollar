import { useEffect } from "react";
import { Link, Outlet, useLocation } from "react-router";
import { SOURCE_URL, type Market } from "../api";
import { useCart } from "../cart";
import { LANGS, useI18n, type Lang } from "../i18n";
import { en, th, ar } from "../messages";
import { useInstallPrompt } from "../install";
import { SearchBox } from "./SearchBox";
import { useSession } from "../session";

const LANG_NAMES: Record<Lang, string> = { en: en["lang.name"], th: th["lang.name"], ar: ar["lang.name"] };
const MARKETS: Market[] = ["US", "TH", "SA"];

export function Layout() {
  const { t, lang, setLang, market, setMarket } = useI18n();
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
          <span>
            {t("footer.source")} <a href={SOURCE_URL}>{t("footer.code")}</a>
            {" · "}
            <Link to="/app">{t("footer.app")}</Link>
            {" · "}
            {me ? <Link to="/orders">{t("nav.orders")}</Link> : <Link to="/signin">{t("nav.signIn")}</Link>}
          </span>
        </div>
      </footer>
    </>
  );
}
