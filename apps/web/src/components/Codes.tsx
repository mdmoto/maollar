import { useState } from "react";
import { command, type SensitiveAction } from "../api";
import { useI18n } from "../i18n";

export type CodeValues = { totp: string; email: string };

/**
 * 双重验证的两个输入框：身份验证器的码 + 绑定到这次操作的邮箱验证码。
 * 发码时把操作内容一起发给服务器，邮件里会写明是什么操作。
 */
export function Codes({
  request,
  value,
  onChange,
  withTotp = true,
  disabled,
}: {
  request: SensitiveAction | null;
  value: CodeValues;
  onChange(v: CodeValues): void;
  withTotp?: boolean;
  disabled?: boolean;
}) {
  const { t, explain } = useI18n();
  const [sent, setSent] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function send() {
    if (!request) return;
    setSending(true);
    setError(null);
    try {
      await command("security.sendCode", request);
      setSent(true);
    } catch (e) {
      setError(explain(e));
    } finally {
      setSending(false);
    }
  }
  const digits = (s: string) => s.replace(/\D/g, "").slice(0, 6);
  return (
    <div className="codes">
      {withTotp && (
        <div>
          <label htmlFor="code-app">{t("codes.app")}</label>
          <input
            id="code-app"
            inputMode="numeric"
            autoComplete="one-time-code"
            dir="ltr"
            placeholder="000000"
            value={value.totp}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, totp: digits(e.target.value) })}
          />
        </div>
      )}
      <div>
        <label htmlFor="code-email">{t("codes.email")}</label>
        <div className="code-row">
          <input
            id="code-email"
            inputMode="numeric"
            dir="ltr"
            placeholder="000000"
            value={value.email}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, email: digits(e.target.value) })}
          />
          <button type="button" className="quiet" disabled={!request || sending || disabled} onClick={() => void send()}>
            {t("codes.send")}
          </button>
        </div>
        {sent && <p className="xs muted">{t("codes.sent")}</p>}
        {error && <p className="error">{error}</p>}
      </div>
    </div>
  );
}

export const codesReady = (v: CodeValues, withTotp = true) => v.email.length === 6 && (!withTotp || v.totp.length === 6);
