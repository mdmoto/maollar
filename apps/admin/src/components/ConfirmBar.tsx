/**
 * 页面内的确认条：代替浏览器自带的 confirm 弹窗。
 * 浏览器弹窗可能被屏蔽（之前勾过"阻止此网页再弹出对话框"、App 内嵌浏览器等），被屏蔽时会悄悄当成"取消"，用户只看到点了没反应。
 */
export function ConfirmBar({
  message,
  confirmLabel,
  busy,
  onConfirm,
  onCancel,
}: {
  message: string;
  confirmLabel: string;
  busy?: boolean;
  onConfirm(): void;
  onCancel(): void;
}) {
  return (
    <div className="confirm-bar" role="alertdialog" aria-label={message}>
      <p style={{ whiteSpace: "pre-line" }}>{message}</p>
      <div className="row">
        <button type="button" className="danger" onClick={onConfirm} disabled={busy} autoFocus>
          {busy ? "正在处理…" : confirmLabel}
        </button>
        <button type="button" className="quiet" onClick={onCancel} disabled={busy}>
          取消
        </button>
      </div>
    </div>
  );
}
