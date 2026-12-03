import { useCallback, useEffect, useRef, useState } from "react";
import { Link, Navigate } from "react-router";
import { ApiError, command, query, type ExchangeStatus } from "../api";
import { Codes, codesReady, type CodeValues } from "../components/Codes";
import { TotpSetup } from "../components/TotpSetup";
import { useI18n } from "../i18n";
import type { MessageKey } from "../messages";
import { useSession } from "../session";
import { connect, onWalletsChanged, signProof, solanaWallets, type Challenge, type Proof, type SolWallet } from "../solana-wallet";
import { walletLink, WALLETS } from "../wallets";

/**
 * 兑换页（docs/06 §13）。只能从账户页的"兑换"按钮进入：带一次性票据，换成 15 分钟的入口令牌，令牌只放在内存里。
 * 直接打开、刷新或从其他链接进入，都只显示"请从账户进入"。
 */
export function Exchange() {
  const { t, explain } = useI18n();
  const { me, loading } = useSession();
  const [entry, setEntry] = useState<string | null>(null);
  const [entering, setEntering] = useState(true);
  const [status, setStatus] = useState<ExchangeStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const took = useRef(false);

  useEffect(() => {
    if (loading || took.current) return;
    took.current = true;
    const ticket = window.location.hash.slice(1);
    // 立刻清掉地址栏里的票据，无论能否使用
    if (ticket) window.history.replaceState(null, "", window.location.pathname);
    if (!me || !ticket) {
      setEntering(false);
      return;
    }
    command<{ entry: string }>("exchange.enter", { ticket }).then(
      (r) => setEntry(r.entry),
      () => setEntry(null),
    ).finally(() => setEntering(false));
  }, [loading, me]);

  const load = useCallback(async () => {
    if (!entry) return;
    try {
      setStatus(await query<ExchangeStatus>("exchange.status", { entry }));
    } catch (e) {
      setError(explain(e));
    }
  }, [entry, explain]);
  useEffect(() => {
    void load();
  }, [load]);

  // 有正在发送的兑换时每 3 秒刷新一次
  const sending = status?.exchanges.some((x) => x.status === "requested");
  useEffect(() => {
    if (!sending) return;
    const id = setInterval(() => void load(), 3000);
    return () => clearInterval(id);
  }, [sending, load]);

  if (loading || entering) return <p className="muted">{t("loading")}</p>;
  if (!me) return <Navigate to="/signin?next=/account" replace />;
  if (!entry) {
    return (
      <div className="entry-only">
        <h1>{t("exchange.entryTitle")}</h1>
        <p>{t("exchange.entryBody")}</p>
        <p className="rule">{t("rule.never")}</p>
        <Link className="button" to="/account">
          {t("exchange.toAccount")}
        </Link>
      </div>
    );
  }
  if (!status) return error ? <p className="error">{error}</p> : <p className="muted">{t("loading")}</p>;

  const s = status;
  const blocked = s.security.frozen ? t("account.frozen") : s.security.hold ? t("account.hold", { date: new Date(s.security.hold.until).toLocaleDateString() }) : null;
  const step = !s.security.totpEnabled ? 1 : !s.payout ? 2 : 3;

  return (
    <div className="exchange-page">
      <header className="exchange-head">
        <h1>{t("exchange.title")}</h1>
        <p className="lede">{t("exchange.lede")}</p>
        <p className="demo-flag">{t(`exchange.demo.${s.network}` as MessageKey)}</p>
      </header>
      <p className="rule">{t("rule.never")}</p>
      {s.paused.paused && <p className="banner">{t("exchange.paused", { reason: s.paused.reason ?? "" })}</p>}
      {blocked && <p className="banner">{blocked}</p>}
      {error && <p className="error">{error}</p>}

      <ol className="ex-steps">
        <li className={step === 1 ? "current" : "done"}>
          <h2>{t("exchange.step.security")}</h2>
          {s.security.totpEnabled ? (
            <p className="small muted">{t("totp.enabled")}</p>
          ) : (
            <>
              <p className="small">{t("exchange.needTotp")}</p>
              <TotpSetup onDone={() => void load()} />
            </>
          )}
        </li>
        <li className={step === 2 ? "current" : step > 2 ? "done" : "later"}>
          <h2>{t("exchange.step.wallet")}</h2>
          {step >= 2 && <PayoutWallet status={s} entry={entry} onChanged={() => void load()} />}
        </li>
        <li className={step === 3 ? "current" : "later"}>
          <h2>{t("exchange.step.exchange")}</h2>
          {step === 3 && !blocked && !s.paused.paused && !s.payout?.pending && <ExchangeForm status={s} entry={entry} onDone={() => void load()} />}
        </li>
      </ol>

      <History status={s} />
    </div>
  );
}

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

function PayoutWallet({ status, entry, onChanged }: { status: ExchangeStatus; entry: string; onChanged(): void }) {
  const { t, date, explain } = useI18n();
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const p = status.payout;
  if (!p || changing) {
    return (
      <>
        {!p && <p className="small muted">{t("wallet.none")}</p>}
        <WalletBind
          mode={p ? "change" : "bind"}
          entry={entry}
          onCancel={p ? () => setChanging(false) : undefined}
          onDone={() => {
            setChanging(false);
            onChanged();
          }}
        />
      </>
    );
  }
  async function cancel() {
    try {
      await command("exchange.cancelAddressChange", { entry });
      onChanged();
    } catch (e) {
      setError(explain(e));
    }
  }
  return (
    <div className="stack">
      <p className="wallet-address" dir="ltr">
        {p.address}
      </p>
      <p className="xs muted">{t("wallet.via", { wallet: p.wallet, date: date(p.boundAt) })}</p>
      <p className="small">{t("wallet.lockedNote", { days: status.addressChangeDays })}</p>
      {p.pending ? (
        <div className="banner">
          <p>{t("wallet.pending", { address: short(p.pending.address), date: date(p.pending.effectiveAt) })}</p>
          <button type="button" className="link" onClick={() => void cancel()}>
            {t("wallet.cancelChange")}
          </button>
        </div>
      ) : (
        <div>
          <button type="button" className="quiet" onClick={() => setChanging(true)}>
            {t("wallet.change")}
          </button>
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

function WalletBind({ mode, entry, onCancel, onDone }: { mode: "bind" | "change"; entry: string; onCancel?: (() => void) | undefined; onDone(): void }) {
  const { t, date, explain } = useI18n();
  const [wallets, setWallets] = useState<SolWallet[]>(() => solanaWallets());
  const [proof, setProof] = useState<Proof | null>(null);
  const [codes, setCodes] = useState<CodeValues>({ totp: "", email: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  useEffect(() => onWalletsChanged(() => setWallets(solanaWallets())), []);

  async function prove(w: SolWallet) {
    setError(null);
    setBusy(true);
    try {
      const account = await connect(w);
      const challenge = await command<Challenge>("exchange.walletChallenge", { entry, address: account.address, origin: window.location.origin });
      setProof(await signProof(w, account, challenge));
    } catch (e) {
      setError(e instanceof ApiError ? explain(e) : t("wallet.signFailed"));
    } finally {
      setBusy(false);
    }
  }
  async function submit() {
    if (!proof) return;
    setBusy(true);
    setError(null);
    try {
      const r = await command<{ effectiveAt?: string }>(mode === "bind" ? "exchange.bindAddress" : "exchange.changeAddress", {
        entry,
        ...proof,
        totpCode: codes.totp,
        emailCode: codes.email,
      });
      if (r.effectiveAt) setDone(t("wallet.changeRequested", { date: date(r.effectiveAt) }));
      onDone();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }

  if (done) return <p className="banner ok">{done}</p>;
  return (
    <div className="stack">
      {!proof && (
        <div className="wallet-guide">
          <h3>{t("wallet.guideTitle")}</h3>
          <ol className="steps-list">
            <li>
              {t("wallet.guide1")}
              <ul className="wallet-list">
                {WALLETS.map((w) => (
                  <li key={w.id}>
                    <span>{w.name}</span>
                    <a href={walletLink(w)} target="_blank" rel="noopener noreferrer" dir="ltr">
                      {new URL(w.site).hostname}
                    </a>
                  </li>
                ))}
              </ul>
            </li>
            <li>{t("wallet.guide2")}</li>
            <li>{t("wallet.guide3")}</li>
          </ol>
          <h3>{t("wallet.found")}</h3>
          {wallets.length === 0 ? (
            <p className="small muted">{t("wallet.notFound")}</p>
          ) : (
            <div className="wallet-buttons">
              {wallets.map((w) => (
                <button key={w.name} type="button" className="quiet" disabled={busy} onClick={() => void prove(w)}>
                  {w.icon && <img src={w.icon} alt="" width="20" height="20" />}
                  {t("wallet.connect", { wallet: w.name })}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {proof && (
        <>
          <p className="banner ok">{t("wallet.confirmed", { address: short(proof.address) })}</p>
          <p className="wallet-address" dir="ltr">
            {proof.address}
          </p>
          <Codes request={{ action: mode === "bind" ? "address.bind" : "address.change", entry, address: proof.address }} value={codes} onChange={setCodes} />
          <div className="actions">
            <button type="button" disabled={!codesReady(codes) || busy} onClick={() => void submit()}>
              {mode === "bind" ? t("wallet.bind") : t("wallet.requestChange")}
            </button>
          </div>
        </>
      )}
      {onCancel && (
        <div>
          <button type="button" className="link" onClick={onCancel}>
            {t("common.cancel")}
          </button>
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

function ExchangeForm({ status, entry, onDone }: { status: ExchangeStatus; entry: string; onDone(): void }) {
  const { t, num, explain } = useI18n();
  const [amount, setAmount] = useState("");
  const [codes, setCodes] = useState<CodeValues>({ totp: "", email: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const l = status.limits;
  const value = Number(amount);
  const valid = /^\d+(\.\d{1,8})?$/.test(amount) && value >= Number(l.minimum) && value <= Number(l.perTx) && value <= Number(status.balance.available);
  const maxAmount = Math.min(Number(status.balance.available), Number(l.perTx), Math.max(0, Number(l.perUserDay) - Number(status.usedToday)));

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await command("exchange.request", { entry, amount, totpCode: codes.totp, emailCode: codes.email });
      setOk(true);
      setAmount("");
      setCodes({ totp: "", email: "" });
      onDone();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack">
      <dl className="figures">
        <div>
          <dt>{t("account.available")}</dt>
          <dd className="num big">{num(Number(status.balance.available), 2)}</dd>
        </div>
      </dl>
      <div>
        <label htmlFor="amount">{t("exchange.amount")}</label>
        <div className="code-row">
          <input
            id="amount"
            inputMode="decimal"
            dir="ltr"
            value={amount}
            onChange={(e) => {
              setOk(false);
              setAmount(e.target.value.replace(/[^\d.]/g, ""));
            }}
          />
          <button type="button" className="quiet" onClick={() => setAmount(String(Math.floor(maxAmount)))}>
            {t("exchange.max")}
          </button>
        </div>
        <p className="xs muted">
          {t("exchange.limits", { min: num(Number(l.minimum)), perTx: num(Number(l.perTx)), perDay: num(Number(l.perUserDay)), used: num(Number(status.usedToday), 2) })}
        </p>
      </div>
      {valid && <p className="small">{t("exchange.arrives", { amount: num(value * 0.995, 4), tail: status.payout!.address.slice(-4) })}</p>}
      <Codes request={valid ? { action: "exchange", entry, amount } : null} value={codes} onChange={setCodes} />
      <div className="actions">
        <button type="button" disabled={!valid || !codesReady(codes) || busy} onClick={() => void submit()}>
          {t("exchange.submit")}
        </button>
      </div>
      {ok && <p className="banner ok">{t("exchange.requested")}</p>}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

function History({ status }: { status: ExchangeStatus }) {
  const { t, num, date } = useI18n();
  return (
    <section className="ex-history" aria-labelledby="hist">
      <h2 id="hist">{t("exchange.history")}</h2>
      {status.exchanges.length === 0 ? (
        <p className="small muted">{t("exchange.empty")}</p>
      ) : (
        <table>
          <tbody>
            {status.exchanges.map((x) => (
              <tr key={x.exchangeId}>
                <td className="num">{num(Number(x.amount), 2)}</td>
                <td>
                  <span className={`status ${x.status === "settled" ? "delivered" : x.status === "failed" ? "cancelled" : "paid"}`}>{t(`exchange.status.${x.status}` as MessageKey)}</span>
                </td>
                <td className="xs muted">{date(x.requestedAt)}</td>
                <td className="xs">
                  {x.txSignature && status.network === "devnet" ? (
                    <a href={`https://explorer.solana.com/tx/${x.txSignature}?cluster=devnet`} target="_blank" rel="noopener noreferrer">
                      {t("exchange.viewTx")}
                    </a>
                  ) : x.txSignature ? (
                    <code dir="ltr">{short(x.txSignature)}</code>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="xs muted">{t("exchange.transparency")}</p>
    </section>
  );
}
