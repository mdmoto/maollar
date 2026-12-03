import { useEffect, useState } from "react";
import { Navigate, useSearchParams } from "react-router";
import { command, query } from "../api";
import { LimitsFields, limitsInput, type LimitValues } from "../components/Limits";
import { useI18n } from "../i18n";
import type { MessageKey } from "../messages";
import { useSession } from "../session";

type Req = { clientName: string; redirectHost: string; scopes: string[]; expiresAt: string };
const RIGHT: Record<string, MessageKey> = { "orders.place": "ai.right.orders", "wallet.pay": "ai.right.wallet" };
const DAYS = [7, 30, 90, 365];

/** OAuth 同意页：AI 助手把买家送来，买家看清楚它要什么权限，再决定是否允许 */
export function Consent() {
  const { t, explain } = useI18n();
  const { me, loading } = useSession();
  const [params] = useSearchParams();
  const requestId = params.get("request") ?? "";
  const [req, setReq] = useState<Req | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [limits, setLimits] = useState<LimitValues>({ perOrderUsd: "", totalUsd: "" });

  useEffect(() => {
    if (!me || !requestId) return;
    query<Req>("oauth.request", { requestId }).then(setReq, () => setGone(true));
  }, [me, requestId]);

  if (loading) return <p className="muted">{t("loading")}</p>;
  if (!me) return <Navigate to={`/signin?next=${encodeURIComponent(`/authorize?request=${requestId}`)}`} replace />;

  async function answer(allow: boolean) {
    setBusy(true);
    setError(null);
    try {
      const r = allow
        ? await command<{ redirectUrl: string }>("oauth.approve", { requestId, expiresInDays: days, limits: limitsInput(limits) })
        : await command<{ redirectUrl: string }>("oauth.deny", { requestId });
      window.location.assign(r.redirectUrl);
    } catch (e) {
      setError(explain(e));
      setBusy(false);
    }
  }

  if (gone || !requestId)
    return (
      <div className="consent">
        <p>{t("consent.expired")}</p>
      </div>
    );
  if (!req) return <p className="muted">{t("loading")}</p>;

  return (
    <div className="consent">
      <div className="consent-head">
        <img src="/logo-192.png" alt="" width="56" height="56" />
        <span className="consent-link" aria-hidden="true" />
        <span className="consent-ai" aria-hidden="true">
          AI
        </span>
      </div>
      <h1>{t("consent.title", { client: req.clientName })}</h1>
      {/* 名称是客户端自己报的，任何人都能注册；真正能核对的是回跳的网址 */}
      <p className="banner small">{t("consent.check", { host: req.redirectHost })}</p>
      <p className="muted">{t("consent.lede")}</p>
      <ul className="consent-rights">
        <li>{t("ai.always")}</li>
        {req.scopes.map((s) => (
          <li key={s}>{RIGHT[s] ? t(RIGHT[s]) : s}</li>
        ))}
      </ul>
      {!req.scopes.includes("wallet.pay") && <p className="banner small">{t("consent.cannotPay")}</p>}
      <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="small muted" style={{ marginBlockEnd: "0.4rem" }}>
          {t("ai.valid")}
        </legend>
        <div className="options">
          {DAYS.map((d) => (
            <label key={d}>
              <input type="radio" name="days" checked={days === d} onChange={() => setDays(d)} />
              {t("ai.days", { n: d })}
            </label>
          ))}
        </div>
      </fieldset>
      {req.scopes.some((s) => s === "orders.place" || s === "wallet.pay") && <LimitsFields value={limits} onChange={setLimits} />}
      <div className="consent-actions">
        <button type="button" onClick={() => void answer(true)} disabled={busy}>
          {busy ? t("consent.sending") : t("consent.allow")}
        </button>
        <button type="button" className="quiet" onClick={() => void answer(false)} disabled={busy}>
          {t("consent.deny")}
        </button>
      </div>
      <p className="xs muted">{t("consent.back", { host: req.redirectHost })}</p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
