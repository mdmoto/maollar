import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { useCallback, useEffect, useState } from "react";
import { Navigate, useNavigate } from "react-router";
import { ApiError, command, query, type MaocoinBalance, type Security } from "../api";
import { Codes, codesReady, type CodeValues } from "../components/Codes";
import { TotpSetup } from "../components/TotpSetup";
import { useI18n } from "../i18n";
import { useSession } from "../session";

/** 账户：Maocoin 余额、兑换入口（唯一入口）、身份验证器、防钓鱼码 */
export function Account() {
  const { t, num, date, explain } = useI18n();
  const { me, loading, signOut } = useSession();
  const navigate = useNavigate();
  const [balance, setBalance] = useState<MaocoinBalance | null>(null);
  const [security, setSecurity] = useState<Security | null>(null);
  const [exchangeOpen, setExchangeOpen] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [panel, setPanel] = useState<"totp" | "reset" | "anti" | "passkey" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    query<MaocoinBalance>("maocoin.balance").then(setBalance, (e) => setError(explain(e)));
    query<Security>("security.status").then(setSecurity, (e) => setError(explain(e)));
    query<{ exchange: { network: string | null } }>("transparency.summary").then(
      (s) => setExchangeOpen(Boolean(s.exchange.network)),
      () => setExchangeOpen(false),
    );
  }, [explain]);
  useEffect(() => {
    if (me) load();
  }, [me]); // eslint-disable-line react-hooks/exhaustive-deps

  async function openExchange() {
    setError(null);
    try {
      const { ticket } = await command<{ ticket: string }>("exchange.ticket");
      // 票据放在 # 后面：不会出现在服务器日志和 Referer 里；兑换页取出后立即从地址栏清除
      navigate(`/exchange#${ticket}`);
    } catch (e) {
      setError(explain(e));
    }
  }

  if (loading) return <p className="muted">{t("loading")}</p>;
  if (!me) return <Navigate to="/signin?next=/account" replace />;
  const n = (s: string | undefined) => (s === undefined ? "…" : num(Number(s), 2));

  return (
    <div className="account-page">
      <h1 className="page-title">{t("account.title")}</h1>
      {me.email && (
        <p className="account-who muted">
          {t("account.signedInAs")} <strong dir="ltr">{me.email}</strong>
        </p>
      )}
      {error && <p className="error">{error}</p>}

      <section className="panel" aria-labelledby="mc">
        <h2 id="mc">{t("account.maocoin")}</h2>
        <dl className="figures">
          <div>
            <dt>{t("account.available")}</dt>
            <dd className="num big">{n(balance?.available)}</dd>
          </div>
          <div>
            <dt>{t("account.frozenRewards")}</dt>
            <dd className="num">{n(balance?.frozen)}</dd>
          </div>
          <div>
            <dt>{t("account.exchanging")}</dt>
            <dd className="num">{n(balance?.exchanging)}</dd>
          </div>
        </dl>
        <p className="small muted">{t("account.maocoinNote")}</p>
        <div className="exchange-entry">
          <button type="button" disabled={!exchangeOpen} onClick={() => void openExchange()}>
            {t("account.exchange")}
          </button>
          <p className="small muted">{exchangeOpen === false ? t("account.exchangeOff") : t("account.exchangeNote")}</p>
        </div>
      </section>

      <section className="panel" aria-labelledby="sec">
        <h2 id="sec">{t("account.security")}</h2>
        {security?.frozen && <p className="banner">{t("account.frozen")}</p>}
        {security?.hold && <p className="banner">{t("account.hold", { date: date(security.hold.until) })}</p>}
        {notice && <p className="banner ok">{notice}</p>}
        {security?.resetReview?.status === "pending" && <p className="banner">{t("account.reviewPending", { date: date(security.resetReview.requestedAt) })}</p>}
        {security?.resetReview?.status === "rejected" && <p className="banner">{t("account.reviewRejected")}</p>}

        <div className="setting">
          <div>
            <h3>{t("account.totp")}</h3>
            <p className="small muted">{security ? (security.totpEnabled ? t("account.on") : t("account.notSet")) : "…"}</p>
          </div>
          {security && !security.totpEnabled && panel !== "totp" && (
            <button type="button" className="quiet" onClick={() => setPanel("totp")}>
              {t("account.setUp")}
            </button>
          )}
          {security?.totpEnabled && security.resetReview?.status !== "pending" && panel !== "reset" && (
            <button type="button" className="link" onClick={() => setPanel("reset")}>
              {t("account.totpLost")}
            </button>
          )}
        </div>
        {panel === "totp" && (
          <TotpSetup
            onDone={() => {
              setPanel(null);
              setNotice(t("totp.enabled"));
              load();
            }}
          />
        )}
        {panel === "reset" && security && (
          <TotpReset
            passkeys={security.passkeys ?? 0}
            pending={security.resetReview?.status === "pending"}
            onCancel={() => setPanel(null)}
            onDone={(until) => {
              setPanel(null);
              if (until) setNotice(t("account.totpRemoved", { date: date(until) }));
              load();
            }}
          />
        )}

        <div className="setting">
          <div>
            <h3>{t("account.passkeys")}</h3>
            <p className="small muted">{security ? (security.passkeys ? t("account.passkeyCount", { n: security.passkeys }) : t("account.notSet")) : "…"}</p>
          </div>
          {security && panel !== "passkey" && (
            <button type="button" className="quiet" onClick={() => setPanel("passkey")}>
              {t("account.passkeyAdd")}
            </button>
          )}
        </div>
        {panel === "passkey" && security && (
          <AddPasskey
            withTotp={security.totpEnabled}
            onCancel={() => setPanel(null)}
            onDone={() => {
              setPanel(null);
              setNotice(t("account.passkeyAdded"));
              load();
            }}
          />
        )}

        <div className="setting">
          <div>
            <h3>{t("account.anti")}</h3>
            <p className="small muted">{security?.antiPhishing ? <strong dir="auto">{security.antiPhishing}</strong> : t("account.notSet")}</p>
          </div>
          {security && panel !== "anti" && (
            <button type="button" className="quiet" onClick={() => setPanel("anti")}>
              {security.antiPhishing ? t("account.antiChange") : t("account.antiSet")}
            </button>
          )}
        </div>
        {panel === "anti" && security && (
          <AntiPhishing
            withTotp={security.totpEnabled}
            onCancel={() => setPanel(null)}
            onDone={(code) => {
              setPanel(null);
              setNotice(t("account.antiSaved", { code }));
              load();
            }}
          />
        )}
        <p className="rule">{t("rule.never")}</p>
      </section>
      <div>
        <button type="button" className="quiet" onClick={() => void signOut()}>
          {t("nav.signOut")}
        </button>
      </div>
    </div>
  );
}

function TotpReset({ passkeys, pending, onCancel, onDone }: { passkeys: number; pending: boolean; onCancel(): void; onDone(until: string | null): void }) {
  const { t, explain } = useI18n();
  const [codes, setCodes] = useState<CodeValues>({ totp: "", email: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function withPasskey() {
    setBusy(true);
    setError(null);
    try {
      const options = await command<Record<string, unknown>>("security.passkeyOptions", { purpose: "totp.reset" });
      const passkey = await startAuthentication({ optionsJSON: options as never });
      const r = await command<{ holdUntil: string }>("security.totpReset", { emailCode: codes.email, passkey });
      onDone(r.holdUntil);
    } catch (e) {
      setError(e instanceof ApiError ? explain(e) : t("error.INVALID_PASSKEY"));
    } finally {
      setBusy(false);
    }
  }
  async function forReview() {
    setBusy(true);
    setError(null);
    try {
      await command("security.totpResetReview", { emailCode: codes.email });
      onDone(null);
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  if (pending) return null;
  return (
    <div className="stack sub">
      <p className="small">{passkeys > 0 ? t("account.totpResetPasskey") : t("account.totpResetReviewNote")}</p>
      <Codes request={{ action: "totp.reset" }} value={codes} onChange={setCodes} withTotp={false} />
      <div className="actions">
        <button type="button" disabled={!codesReady(codes, false) || busy} onClick={() => void (passkeys > 0 ? withPasskey() : forReview())}>
          {passkeys > 0 ? t("account.totpResetConfirm") : t("account.totpResetReviewSend")}
        </button>
        <button type="button" className="quiet" onClick={onCancel}>
          {t("common.cancel")}
        </button>
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

/** 添加通行密钥；开通了身份验证器的账户还要输入验证器的码 */
function AddPasskey({ withTotp, onCancel, onDone }: { withTotp: boolean; onCancel(): void; onDone(): void }) {
  const { t, explain } = useI18n();
  const [totp, setTotp] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function create() {
    setBusy(true);
    setError(null);
    try {
      const options = await command<Record<string, unknown>>("auth.passkeyRegisterOptions");
      const response = await startRegistration({ optionsJSON: options as never });
      await command("auth.passkeyRegister", { response, ...(withTotp ? { totpCode: totp } : {}) });
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? explain(e) : t("account.passkeyFailed"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack sub">
      <p className="small">{t("account.passkeyNote")}</p>
      {withTotp && (
        <div style={{ maxWidth: "16rem" }}>
          <label htmlFor="pk-totp">{t("codes.app")}</label>
          <input id="pk-totp" inputMode="numeric" dir="ltr" placeholder="000000" value={totp} onChange={(e) => setTotp(e.target.value.replace(/\D/g, "").slice(0, 6))} />
        </div>
      )}
      <div className="actions">
        <button type="button" disabled={busy || (withTotp && totp.length !== 6)} onClick={() => void create()}>
          {t("account.passkeyCreate")}
        </button>
        <button type="button" className="quiet" onClick={onCancel}>
          {t("common.cancel")}
        </button>
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

function AntiPhishing({ withTotp, onCancel, onDone }: { withTotp: boolean; onCancel(): void; onDone(code: string): void }) {
  const { t, explain } = useI18n();
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<CodeValues>({ totp: "", email: "" });
  const [error, setError] = useState<string | null>(null);
  const valid = /^[\p{L}\p{N} _-]{4,20}$/u.test(code.trim());
  async function submit() {
    try {
      const r = await command<{ antiPhishing: string }>("security.setAntiPhishing", {
        code: code.trim(),
        emailCode: codes.email,
        ...(withTotp ? { totpCode: codes.totp } : {}),
      });
      onDone(r.antiPhishing);
    } catch (e) {
      setError(explain(e));
    }
  }
  return (
    <div className="stack sub">
      <p className="small">{t("account.antiNote")}</p>
      <div>
        <label htmlFor="anti">{t("account.anti")}</label>
        <input id="anti" dir="auto" maxLength={20} placeholder={t("anti.placeholder")} value={code} onChange={(e) => setCode(e.target.value)} />
      </div>
      <Codes request={valid ? { action: "antiPhishing.set", code: code.trim() } : null} value={codes} onChange={setCodes} withTotp={withTotp} />
      <div className="actions">
        <button type="button" disabled={!valid || !codesReady(codes, withTotp)} onClick={() => void submit()}>
          {t("common.save")}
        </button>
        <button type="button" className="quiet" onClick={onCancel}>
          {t("common.cancel")}
        </button>
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
