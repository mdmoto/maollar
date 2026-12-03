import { useState } from "react";
import { command, explain } from "../api";

/** 审核决定：通过，或选原因驳回（原因和备注会告诉商家） */
export function Decide({ op, idField, id, reasons, approveText, onDone }: { op: string; idField: string; id: string; reasons: [string, string][]; approveText: string; onDone(): Promise<void> }) {
  const [mode, setMode] = useState<"idle" | "reject">("idle");
  const [reason, setReason] = useState(reasons[0]![0]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(decision: "approve" | "reject") {
    setBusy(true);
    setError(null);
    try {
      await command(op, { [idField]: id, decision, ...(decision === "reject" ? { reasonCode: reason, ...(note.trim() ? { note: note.trim() } : {}) } : {}) });
      await onDone();
      setMode("idle");
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel decide">
      <h3>审核</h3>
      {mode === "idle" ? (
        <div className="buttons">
          <button type="button" onClick={() => void send("approve")} disabled={busy}>
            {approveText}
          </button>
          <button type="button" className="danger" onClick={() => setMode("reject")} disabled={busy}>
            驳回
          </button>
        </div>
      ) : (
        <>
          <div className="radio-cards" role="radiogroup" aria-label="驳回原因">
            {reasons.map(([code, text]) => (
              <label key={code}>
                <input type="radio" name="reason" checked={reason === code} onChange={() => setReason(code)} />
                {text}
              </label>
            ))}
          </div>
          <div>
            <label htmlFor="note">给商家的说明{reason === "OTHER" ? "（必填）" : "（可选）"}</label>
            <textarea id="note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} />
          </div>
          <div className="buttons">
            <button type="button" className="danger" onClick={() => void send("reject")} disabled={busy || (reason === "OTHER" && !note.trim())}>
              确认驳回
            </button>
            <button type="button" className="quiet" onClick={() => setMode("idle")} disabled={busy}>
              取消
            </button>
          </div>
        </>
      )}
      {error && <p className="error">{error}</p>}
      <p className="xs faint">决定以你的管理员编号写入公开账本，不能撤回；驳回后商家修改并重新盖章，会再次进入待审核。</p>
    </div>
  );
}
