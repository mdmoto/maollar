import QRCode from "qrcode";
import { useState } from "react";
import { command } from "../api";
import { useI18n } from "../i18n";
import { Codes, codesReady, type CodeValues } from "./Codes";

/** 开通身份验证器：扫码 → 输入验证器上的码和邮箱验证码 */
export function TotpSetup({ onDone }: { onDone(): void }) {
  const { t, explain } = useI18n();
  const [setup, setSetup] = useState<{ secret: string; svg: string } | null>(null);
  const [codes, setCodes] = useState<CodeValues>({ totp: "", email: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start() {
    setError(null);
    try {
      const r = await command<{ secret: string; otpauthUri: string }>("security.totpSetup");
      const svg = await QRCode.toString(r.otpauthUri, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
      setSetup({ secret: r.secret, svg });
    } catch (e) {
      setError(explain(e));
    }
  }
  async function enable() {
    setBusy(true);
    setError(null);
    try {
      await command("security.totpEnable", { totpCode: codes.totp, emailCode: codes.email });
      onDone();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }

  if (!setup) {
    return (
      <div className="stack">
        <p>{t("totp.step1")}</p>
        <div>
          <button type="button" onClick={() => void start()}>
            {t("account.setUp")}
          </button>
        </div>
        {error && <p className="error">{error}</p>}
      </div>
    );
  }
  return (
    <ol className="steps-list">
      <li>{t("totp.step1")}</li>
      <li>
        <p>{t("totp.step2")}</p>
        <div className="qr" aria-hidden="true" dangerouslySetInnerHTML={{ __html: setup.svg }} />
        <p className="small">
          {t("totp.key")}:{" "}
          <code className="secret" dir="ltr">
            {setup.secret.replace(/(.{4})/g, "$1 ").trim()}
          </code>
        </p>
      </li>
      <li>
        <p>{t("totp.step3")}</p>
        <Codes request={{ action: "totp.enable" }} value={codes} onChange={setCodes} />
        <div className="actions">
          <button type="button" disabled={!codesReady(codes) || busy} onClick={() => void enable()}>
            {t("totp.enable")}
          </button>
        </div>
        {error && <p className="error">{error}</p>}
      </li>
    </ol>
  );
}
