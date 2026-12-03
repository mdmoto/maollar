import { useState, type FormEvent } from "react";
import { Link } from "react-router";
import { command, explain, query } from "../api";
import { useLoad } from "../util";

type Item = { supplierId: string; status: string; companyName: string | null; attestedAt: string | null };

export function Invite() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const invited = useLoad(() => query<{ items: Item[] }>("admin.suppliers", { status: "invited" }), []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const r = await command<{ supplierId: string }>("supplier.invite", { email: email.trim() });
      setMsg({ ok: true, text: `已邀请，商家编号 ${r.supplierId}。请把商家端地址发给对方，用这个邮箱登录即可。` });
      setEmail("");
      await invited.reload();
    } catch (err) {
      setMsg({ ok: false, text: explain(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>邀请商家</h1>
          <p className="muted">商家只能由平台或合作伙伴邀请加入。邮箱只存私密部分，公开账本里只出现商家编号。</p>
        </div>
      </div>
      <form className="panel stack" style={{ maxWidth: "32rem", marginBottom: "1.5rem" }} onSubmit={submit}>
        <div>
          <label htmlFor="em">商家的邮箱</label>
          <input id="em" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div>
          <button disabled={busy}>发出邀请</button>
        </div>
        {msg && <p className={msg.ok ? "notice ok" : "error"}>{msg.text}</p>}
      </form>
      <h2 style={{ marginBottom: "0.6rem" }}>已邀请、还没加入</h2>
      <div className="table-wrap" style={{ maxWidth: "40rem" }}>
        <table>
          <tbody>
            {invited.data?.items.map((s) => (
              <tr key={s.supplierId}>
                <td>
                  <Link to={`/suppliers/${s.supplierId}`}>
                    <code>{s.supplierId}</code>
                  </Link>
                </td>
                <td className="faint">等待商家用邀请邮箱登录</td>
              </tr>
            ))}
            {invited.data && invited.data.items.length === 0 && (
              <tr>
                <td className="empty">没有</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
