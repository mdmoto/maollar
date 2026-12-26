import { useState, type FormEvent } from "react";
import { command, uploadPhoto, type Order } from "../api";
import { useI18n } from "../i18n";
import type { MessageKey } from "../messages";

const REASONS = ["not_received", "damaged", "wrong_item", "not_as_described", "missing_parts", "changed_mind", "other"] as const;

/**
 * 售后（docs/07 B40）：有问题的订单申请退款；已有申请时显示进度和结果。
 * 付款后即可申请，确认收货后到售后期截止前仍可申请；同一时间只有一个申请。
 */
export function AfterSale({ o, onChange }: { o: Order; onChange(): Promise<unknown> }) {
  const { t, usd, date, explain } = useI18n();
  const paid = Number(o.payment?.amountUsd ?? 0);
  const left = Math.max(0, paid - o.refunds.reduce((n, r) => n + Number(r.amountUsd), 0));
  const a = o.afterSale ?? null;
  const open = a?.status === "open";
  const inWindow = o.status === "paid" || o.status === "shipped" || (o.status === "delivered" && (!o.afterSaleUntil || Date.parse(o.afterSaleUntil) > Date.now()));
  const canAsk = !open && inWindow && left > 0;

  const [form, setForm] = useState(false);
  const [reason, setReason] = useState<(typeof REASONS)[number]>("damaged");
  const [amount, setAmount] = useState(left.toFixed(2));
  const [description, setDescription] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      let photos: string[] = [];
      try {
        photos = await Promise.all(files.map(uploadPhoto));
      } catch {
        setError(t("as.uploadFailed"));
        return;
      }
      await command("orders.requestRefund", { orderId: o.orderId, reason, amountUsd: Number(amount).toFixed(2), description: description.trim(), ...(photos.length ? { photos } : {}) });
      setForm(false);
      setFiles([]);
      setDescription("");
      await onChange();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  async function withdraw() {
    if (!a) return;
    setBusy(true);
    setError(null);
    try {
      await command("orders.withdrawRefundRequest", { orderId: o.orderId, requestId: a.requestId });
      await onChange();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  const amountOk = Number(amount) > 0 && Number(amount) <= left + 0.0001;
  return (
    <section className="after-sale">
      {a && (
        <div className={`banner ${open ? "" : a.outcome === "refunded" ? "ok" : ""} small`} role="status">
          <strong>{open ? t("as.sent") : t(`as.outcome.${a.outcome}` as MessageKey)}</strong>
          <span className="muted"> · {t("as.requested", { reason: t(`as.reason.${a.reason}` as MessageKey), amount: usd(a.amountUsd) })}</span>
          {open && <p className="xs">{t(o.status === "delivered" ? "as.sentNoteDelivered" : "as.sentNote")}</p>}
          {open && a.answers[0] && (
            <p className="xs">{a.answers[0].stance === "accept" ? t("as.factoryAccepted") : t("as.factoryDisputed", { note: a.answers[0].note ?? "" })}</p>
          )}
          {!open && a.note && a.outcome === "rejected" && <p className="xs">{t("as.reasonGiven", { note: a.note })}</p>}
          {open && (
            <button type="button" className="quiet small" onClick={() => void withdraw()} disabled={busy}>
              {t("as.withdraw")}
            </button>
          )}
        </div>
      )}
      {canAsk && !form && (
        <div className="after-sale-ask">
          <h3>{t("as.problem")}</h3>
          <p className="xs muted">{t("as.problemNote")}</p>
          {o.status === "delivered" && o.afterSaleUntil && <p className="xs muted">{t("as.until", { date: date(o.afterSaleUntil) })}</p>}
          <button type="button" className="quiet wide" onClick={() => setForm(true)}>
            {t("as.open")}
          </button>
        </div>
      )}
      {canAsk && form && (
        <form className="after-sale-form stack" onSubmit={send}>
          <h3>{t("as.open")}</h3>
          <label htmlFor="as-reason">{t("as.reason")}</label>
          <select id="as-reason" value={reason} onChange={(e) => setReason(e.target.value as (typeof REASONS)[number])}>
            {REASONS.map((r) => (
              <option key={r} value={r}>
                {t(`as.reason.${r}` as MessageKey)}
              </option>
            ))}
          </select>
          <label htmlFor="as-amount">{t("as.amount", { max: usd(left.toFixed(2)) })}</label>
          <input id="as-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} dir="ltr" />
          <label htmlFor="as-desc">{t("as.description")}</label>
          <textarea id="as-desc" rows={4} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} placeholder={t("as.descriptionHint")} required />
          <label htmlFor="as-photos">{t("as.photos")}</label>
          <input
            id="as-photos"
            type="file"
            accept="image/*"
            multiple
            onChange={(e) => {
              const picked = [...(e.target.files ?? [])];
              if (picked.length > 6) setError(t("as.tooMany"));
              else setError(null);
              setFiles(picked.slice(0, 6));
            }}
          />
          <p className="xs muted">{t("as.photosHint")}</p>
          {error && <p className="error">{error}</p>}
          <button className="wide" disabled={busy || !amountOk || description.trim().length < 5}>
            {busy ? t("as.sending") : t("as.send")}
          </button>
          <button type="button" className="quiet wide" onClick={() => setForm(false)} disabled={busy}>
            {t("as.cancel")}
          </button>
        </form>
      )}
      {!form && error && <p className="error">{error}</p>}
    </section>
  );
}
