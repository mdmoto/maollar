import { useState, type FormEvent } from "react";
import { command, explain } from "../api";
import { useSession } from "../session";

export function Login() {
  const { signIn, denied } = useSession();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(denied ? "这个账号不是管理员，不能进入后台。" : null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (!sent) {
        await command("auth.requestCode", { email: email.trim() });
        setSent(true);
      } else {
        const r = await command<{ token: string; account: { kind: string } }>("auth.verifyCode", { email: email.trim(), code, kinds: ["admin"] });
        await signIn(r.token);
      }
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <form onSubmit={submit}>
        <img src="/logo-192.png" alt="" />
        <div>
          <h1>猫楽商城 · 平台后台</h1>
          <p className="muted" style={{ marginTop: "0.35rem" }}>
            只有配置为管理员的邮箱能登录。所有操作都以你的管理员编号记入公开账本。
          </p>
        </div>
        <div>
          <label htmlFor="email">管理员邮箱</label>
          <input id="email" type="email" autoComplete="email" required value={email} disabled={sent} onChange={(e) => setEmail(e.target.value)} />
        </div>
        {sent && (
          <div>
            <label htmlFor="code">邮件里的六位验证码</label>
            <input id="code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} required autoFocus value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
          </div>
        )}
        <button disabled={busy || (sent && code.length !== 6)}>{sent ? "登录" : "发送验证码"}</button>
        {error && <p className="error">{error}</p>}
      </form>
    </div>
  );
}
