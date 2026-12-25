import { startAuthentication, startRegistration, WebAuthnError } from "@simplewebauthn/browser";
import { useState, type FormEvent } from "react";
import { command, explain, query, setToken } from "../api";
import { useSession } from "../session";

/** 用通行密钥换一个"已确认"的管理员会话；成功后返回新令牌 */
async function passkeySignIn(adminId?: string) {
  const options = await command<Record<string, unknown>>("auth.passkeyLoginOptions");
  const response = await startAuthentication({ optionsJSON: options as never });
  const r = await command<{ token: string }>("auth.passkeyLogin", { response, ...(adminId ? { accountId: `admin:${adminId}` } : {}) });
  return r.token;
}

/** 浏览器取消、超时等通行密钥错误给出能看懂的提示 */
function passkeyError(err: unknown) {
  // 通行密钥绑定在 maollar.com 下：从 workers.dev 等别的网址打开后台时浏览器会拒绝
  if (err instanceof Error && (err.name === "SecurityError" || (err instanceof WebAuthnError && err.code === "ERROR_INVALID_RP_ID")))
    return "这个网址不能使用通行密钥，请从 https://admin.maollar.com 进入后台。";
  if (err instanceof WebAuthnError || (err instanceof Error && err.name === "NotAllowedError")) return "已取消，或这台设备上没有可用的通行密钥。";
  return explain(err);
}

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

  async function withPasskey() {
    setBusy(true);
    setError(null);
    try {
      await signIn(await passkeySignIn());
    } catch (err) {
      setError(passkeyError(err));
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
        <button type="button" onClick={() => void withPasskey()} disabled={busy}>
          用通行密钥登录
        </button>
        <p className="xs muted" style={{ textAlign: "center" }}>
          或者用邮箱验证码，之后再用通行密钥确认
        </p>
        <div>
          <label htmlFor="email">管理员邮箱</label>
          <input id="email" type="email" autoComplete="email webauthn" required value={email} disabled={sent} onChange={(e) => setEmail(e.target.value)} />
        </div>
        {sent && (
          <div>
            <label htmlFor="code">邮件里的六位验证码</label>
            <input id="code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} required autoFocus value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
          </div>
        )}
        <button className="quiet" disabled={busy || (sent && code.length !== 6)}>
          {sent ? "下一步" : "发送验证码"}
        </button>
        {error && <p className="error">{error}</p>}
      </form>
    </div>
  );
}

/**
 * 邮箱验证码只是第一步（docs/07 B48）：
 * 已有通行密钥 → 用它确认；还没有 → 在这台设备上添加第一把，然后确认。确认后换成通行密钥会话，原会话作废。
 */
export function PasskeyConfirm() {
  const { adminId, passkeyStep, signIn, signOut } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = passkeyStep && !passkeyStep.hasPasskey;

  async function go() {
    setBusy(true);
    setError(null);
    try {
      if (first) {
        const options = await command<Record<string, unknown>>("auth.passkeyRegisterOptions");
        const response = await startRegistration({ optionsJSON: options as never });
        await command("auth.passkeyRegister", { response });
      }
      const token = await passkeySignIn(adminId ?? undefined);
      // 作废验证码登录的会话，换成通行密钥会话
      await command("auth.logout").catch(() => undefined);
      setToken(null);
      await signIn(token);
      await query("auth.me");
    } catch (err) {
      setError(passkeyError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <div className="form">
        <img src="/logo-192.png" alt="" />
        <div>
          <h1>{first ? "添加通行密钥" : "用通行密钥确认"}</h1>
          <p className="muted" style={{ marginTop: "0.35rem" }}>
            {first
              ? "后台需要两步验证：邮箱验证码之外，还要用这台设备上的通行密钥（指纹、面容或设备密码）确认。先在这台设备上添加一把，以后登录直接用它。"
              : "后台需要两步验证。请用你之前添加的通行密钥（指纹、面容或设备密码）确认是本人。"}
          </p>
          {passkeyStep?.email && <p className="xs muted">管理员 {adminId} · {passkeyStep.email}</p>}
        </div>
        <button type="button" onClick={() => void go()} disabled={busy}>
          {busy ? "请在弹出的窗口中确认…" : first ? "在这台设备上添加通行密钥" : "用通行密钥确认"}
        </button>
        {first && <p className="xs faint">添加后会给管理员邮箱发一封提醒。建议之后再加一把备用的（比如手机），丢了设备也能登录。</p>}
        <button type="button" className="quiet" onClick={() => void signOut()} disabled={busy}>
          退出
        </button>
        {error && <p className="error">{error}</p>}
      </div>
    </div>
  );
}
