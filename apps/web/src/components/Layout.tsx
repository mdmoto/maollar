import { useEffect, useState, type FormEvent } from "react";
import { Link, Outlet, useLocation, useNavigate, useSearchParams } from "react-router";
import { SOURCE_URL, type Market } from "../api";
import { useCart } from "../cart";
import { LANGS, useI18n, type Lang } from "../i18n";
import { en, th, ar } from "../messages";
import { useSession } from "../session";

const LANG_NAMES: Record<Lang, string> = { en: en["lang.name"], th: th["lang.name"], ar: ar["lang.name"] };
const MARKETS: Market[] = ["US", "TH", "SA"];

function SearchBox() {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [q, setQ] = useState(params.get("q") ?? "");
  useEffect(() => {
    setQ(params.get("q") ?? "");
  }, [params]);
  function submit(e: FormEvent) {
    e.preventDefault();
    navigate(q.trim() ? `/?q=${encodeURIComponent(q.trim())}` : "/");
  }
  return (
    <form className="search" role="search" onSubmit={submit}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <circle cx="11" cy="11" r="7" />
        <path d="M20 20l-3.5-3.5" />
      </svg>
      <input type="search" aria-label={t("nav.search")} placeholder={t("nav.search")} value={q} onChange={(e) => setQ(e.target.value)} enterKeyHint="search" />
    </form>
  );
}

/** 安卓等浏览器允许安装时给出的事件（Chrome、Edge、三星浏览器有；Safari 没有） */
type InstallPrompt = Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }> };

function useInstallPrompt() {
  const [ev, setEv] = useState<InstallPrompt | null>(null);
  useEffect(() => {
    // 不拦截浏览器自己的安装提示，只把事件留下来给页面上的"安装"按钮用
    const keep = (e: Event) => setEv(e as InstallPrompt);
    const done = () => setEv(null);
    window.addEventListener("beforeinstallprompt", keep);
    window.addEventListener("appinstalled", done);
    return () => {
      window.removeEventListener("beforeinstallprompt", keep);
      window.removeEventListener("appinstalled", done);
    };
  }, []);
  if (!ev) return null;
  return async () => {
    await ev.prompt();
    await ev.userChoice.catch(() => null);
    setEv(null);
  };
}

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
            {me ? <Link to="/orders">{t("nav.orders")}</Link> : <Link to="/signin">{t("nav.signIn")}</Link>}
          </span>
        </div>
      </footer>
    </>
  );
}
