import { useState } from "react";
import { useSearchParams } from "react-router";
import { command } from "../api";
import { useI18n } from "../i18n";

/** 安全提醒邮件里的冻结链接：不需要登录，一键冻结兑换并撤销待生效的地址更换 */
export function Freeze() {
  const { t, explain } = useI18n();
  const [params] = useSearchParams();
  const token = params.get("t");
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const [error, setError] = useState<string | null>(null);
  async function freeze() {
    setState("busy");
    setError(null);
    try {
      await command("security.freeze", { token });
      setState("done");
    } catch (e) {
      setError(explain(e));
      setState("idle");
    }
  }
  return (
    <div className="entry-only">
      <h1>{t("freeze.title")}</h1>
      {!token ? (
        <p>{t("freeze.noLink")}</p>
      ) : state === "done" ? (
        <p className="banner ok">{t("freeze.done")}</p>
      ) : (
        <>
          <p>{t("freeze.body")}</p>
          <div>
            <button type="button" disabled={state === "busy"} onClick={() => void freeze()}>
              {t("freeze.button")}
            </button>
          </div>
        </>
      )}
      {error && <p className="error">{error}</p>}
      <p className="rule">{t("rule.never")}</p>
    </div>
  );
}
