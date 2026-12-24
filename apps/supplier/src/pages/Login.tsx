import { useState, type FormEvent } from "react";
import { command, explain, SOURCE_URL } from "../api";
import { useSession } from "../session";

/** 登录：邮箱收验证码。账号由合作伙伴邀请时建立，不能自行注册 */
export function Login() {
  const { signIn } = useSession();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function requestCode(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await command("auth.requestCode", { email });
      setSent(true);
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  async function verify(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const s = await command<{ token: string }>("auth.verifyCode", { email, code, kinds: ["supplier"] });
      await signIn(s.token);
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <form onSubmit={sent ? verify : requestCode} noValidate>
        <img src="/logo-192.png" alt="" width="64" height="64" style={{ marginBottom: "1rem" }} />
        <h1>猫楽商城 · 商家</h1>
        <p className="lead">拍照、说一句话，剩下的交给整理助手。卖到美国、泰国、沙特，平台不赚差价。</p>
        <div className="field">
          <label htmlFor="email">邀请邮件收到的邮箱</label>
          <input id="email" type="email" autoComplete="email" inputMode="email" required value={email} onChange={(e) => setEmail(e.target.value)} disabled={sent} />
        </div>
        {sent && (
          <div className="field">
            <label htmlFor="code">邮件里的 6 位验证码</label>
            <input id="code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} autoFocus />
          </div>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="wide" type="submit" disabled={busy || (sent ? code.length !== 6 : !email.includes("@"))}>
          {sent ? "登录" : "发送验证码"}
        </button>
        {sent && (
          <button type="button" className="quiet wide" style={{ marginTop: "0.5rem" }} onClick={() => (setSent(false), setCode(""))}>
            换一个邮箱
          </button>
        )}
        <p className="source-link" style={{ marginTop: "2.5rem" }}>
          还没有账号？请联系邀请你的合作伙伴。<a href={SOURCE_URL}>源代码</a>
        </p>
      </form>
    </div>
  );
}
