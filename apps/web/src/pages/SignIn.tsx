import { useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { APPLE_CLIENT_ID, ApiError, command, GOOGLE_CLIENT_ID } from "../api";
import { useI18n } from "../i18n";
import { useSession } from "../session";

type SessionOut = { token: string };
type Accounts = { accounts?: { accountId: string; kind: string }[] };

declare global {
  interface Window {
    google?: { accounts: { id: { initialize(o: object): void; renderButton(el: HTMLElement, o: object): void } } };
    AppleID?: { auth: { init(o: object): void; signIn(): Promise<{ authorization: { id_token: string } }> } };
  }
}

function loadScript(src: string) {
  return new Promise<void>((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement("script");
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`failed to load ${src}`));
    document.head.appendChild(s);
  });
}

/** 同一邮箱同时是商家和买家时，买家端自动选买家身份 */
async function withBuyerAccount(call: (accountId?: string) => Promise<SessionOut>) {
  try {
    return await call();
  } catch (e) {
    const buyer = e instanceof ApiError && e.code === "ACCOUNT_CHOICE_REQUIRED" ? (e.detail as Accounts)?.accounts?.find((a) => a.kind === "buyer") : undefined;
    if (!buyer) throw e;
    return call(buyer.accountId);
  }
}

export function SignIn() {
  const { t, lang, explain } = useI18n();
  const { signIn, me } = useSession();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  // 只允许站内路径："//evil.com" 和 "/\evil.com" 会被浏览器当成别的网站
  const wanted = params.get("next") ?? "";
  const next = /^\/(?![\/\\])/.test(wanted) ? wanted : "/";
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const googleBox = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (me) navigate(next, { replace: true });
  }, [me]); // eslint-disable-line react-hooks/exhaustive-deps

  async function finish(s: SessionOut, rememberEmail?: string) {
    if (rememberEmail) {
      try {
        localStorage.setItem("maollar.buyer.email", rememberEmail);
      } catch {
        /* 忽略 */
      }
    }
    await signIn(s.token);
    navigate(next, { replace: true });
  }

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }

  function send(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      await command("auth.requestCode", { email: email.trim(), signup: true });
      setSent(true);
    });
  }
  function verify(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const s = await withBuyerAccount((accountId) => command<SessionOut>("auth.verifyCode", { email: email.trim(), code, signup: true, kinds: ["buyer"], ...(accountId ? { accountId } : {}) }));
      await finish(s, email.trim());
    });
  }

  // Google：官方按钮，凭 ID Token + 一次性 nonce 登录。
  // nonce 5 分钟过期、用一次就作废：每 4 分钟换一个新的，登录失败后也马上换，免得页面开久了或失败一次后按钮再点都报 INVALID_CHALLENGE
  const [googleRound, setGoogleRound] = useState(0);
  useEffect(() => {
    if (!GOOGLE_CLIENT_ID) return;
    const t = setInterval(() => setGoogleRound((n) => n + 1), 4 * 60_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (!GOOGLE_CLIENT_ID || !googleBox.current) return;
    let cancelled = false;
    void (async () => {
      try {
        await loadScript("https://accounts.google.com/gsi/client");
        const { nonce } = await command<{ nonce: string }>("auth.oauthNonce");
        if (cancelled || !window.google || !googleBox.current) return;
        window.google.accounts.id.initialize({
          client_id: GOOGLE_CLIENT_ID,
          nonce,
          callback: (r: { credential: string }) =>
            void run(async () => {
              try {
                await finish(await withBuyerAccount((accountId) => command<SessionOut>("auth.oauthLogin", { provider: "google", idToken: r.credential, nonce, kinds: ["buyer"], ...(accountId ? { accountId } : {}) })));
              } finally {
                setGoogleRound((n) => n + 1);
              }
            }),
        });
        googleBox.current.replaceChildren();
        window.google.accounts.id.renderButton(googleBox.current, { theme: "outline", size: "large", width: 360, text: "continue_with", locale: lang });
      } catch {
        /* Google 不可用时不显示按钮 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [lang, googleRound]); // eslint-disable-line react-hooks/exhaustive-deps

  function apple() {
    void run(async () => {
      await loadScript("https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js");
      const { nonce } = await command<{ nonce: string }>("auth.oauthNonce");
      window.AppleID!.auth.init({ clientId: APPLE_CLIENT_ID, scope: "email", redirectURI: `${location.origin}/signin`, usePopup: true, nonce });
      const r = await window.AppleID!.auth.signIn();
      await finish(await withBuyerAccount((accountId) => command<SessionOut>("auth.oauthLogin", { provider: "apple", idToken: r.authorization.id_token, nonce, kinds: ["buyer"], ...(accountId ? { accountId } : {}) })));
    });
  }

  const social = Boolean(GOOGLE_CLIENT_ID || APPLE_CLIENT_ID);
  return (
    <div className="signin">
      <div>
        <h1>{t("signin.title")}</h1>
        <p className="muted" style={{ marginBlockStart: "0.5rem" }}>
          {t("signin.lede")}
        </p>
      </div>
      {!sent ? (
        <form onSubmit={send} className="stack">
          <div>
            <label htmlFor="email">{t("signin.email")}</label>
            <input id="email" type="email" autoComplete="email" dir="ltr" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
          <button className="wide" disabled={busy || !email.includes("@")}>
            {t("signin.send")}
          </button>
        </form>
      ) : (
        <form onSubmit={verify} className="stack">
          <div>
            <label htmlFor="code">{t("signin.code", { email: email.trim() })}</label>
            <input
              id="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              dir="ltr"
              maxLength={6}
              required
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
              style={{ letterSpacing: "0.3em", fontVariantNumeric: "tabular-nums" }}
            />
          </div>
          <button className="wide" disabled={busy || code.length !== 6}>
            {t("signin.verify")}
          </button>
          <button type="button" className="link small" onClick={() => (setSent(false), setCode(""))}>
            {t("signin.other")}
          </button>
        </form>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {social && <div className="or">{t("signin.or")}</div>}
      {GOOGLE_CLIENT_ID && <div ref={googleBox} style={{ minHeight: 44 }} />}
      {APPLE_CLIENT_ID && (
        <button type="button" className="quiet wide" onClick={apple} disabled={busy}>
          <svg width="16" height="18" viewBox="0 0 16 19" aria-hidden="true">
            <path fill="currentColor" d="M13.2 10.1c0-2.3 1.9-3.4 2-3.5-1.1-1.6-2.8-1.8-3.4-1.8-1.4-.1-2.8.9-3.5.9-.7 0-1.8-.9-3-.8C3.7 4.9 2.2 5.8 1.4 7.2c-1.7 2.9-.4 7.2 1.2 9.5.8 1.1 1.7 2.4 2.9 2.4 1.2 0 1.6-.8 3-.8s1.8.8 3 .7c1.3 0 2.1-1.1 2.8-2.3.9-1.3 1.3-2.6 1.3-2.6s-2.4-1-2.4-4zM11 3.3c.6-.8 1.1-1.9 1-3-.9 0-2.1.6-2.7 1.4-.6.7-1.1 1.8-1 2.8 1 .1 2.1-.5 2.7-1.2z" />
          </svg>
          {t("signin.apple")}
        </button>
      )}
    </div>
  );
}
