import { useState } from "react";
import { command, explain } from "../api";
import { useSession } from "../session";

/** 受邀后第一次登录：接受邀请 */
export function Welcome() {
  const { supplier, refresh, signOut } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function join() {
    setBusy(true);
    try {
      await command("supplier.join", { supplierId: supplier!.supplierId });
      await refresh();
    } catch (e) {
      setError(explain(e));
      setBusy(false);
    }
  }
  return (
    <div className="login">
      <div style={{ maxWidth: 420 }} className="stack">
        <h1>欢迎加入 Maollar</h1>
        <p>你受邀成为 Maollar 的供应商。商品直接卖给美国、泰国、沙特的买家和他们的 AI 购物助手。</p>
        <p className="muted">平台不赚差价：售价 = 你的出厂价 + 支付手续费 + 基金拨备 + 经营预算，每一笔都公开可查。</p>
        {error && <p className="error">{error}</p>}
        <button className="wide" onClick={join} disabled={busy}>
          接受邀请
        </button>
        <button className="quiet wide" onClick={signOut}>
          退出
        </button>
      </div>
    </div>
  );
}
