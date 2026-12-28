import { useState, type FormEvent } from "react";
import { Link } from "react-router";
import { command, explain, query } from "../api";
import { ConfirmBar } from "../components/ConfirmBar";
import { money, useLoad, usd, when } from "../util";

type Item = { account: string; asset: string; posted: string; pending: string; party: string; name: string | null; held: string; payableNow: string };
type Settlement = {
  seq: number;
  at: string;
  batchId: string;
  party: string;
  currency: string;
  amount: string;
  usdSpent: string | null;
  provider: string | null;
  reference: string | null;
  note: string | null;
  by: string;
};

const partyName = (i: { party: string; name: string | null }) => (i.party.startsWith("carrier:") ? `物流商 ${i.name ?? i.party.slice(8).toUpperCase()}` : (i.name ?? i.party.slice(9)));

/** 登记一笔已经在线下付出的款：只追加，登记错了要另记一笔调整，不能删 */
function RecordPayout({ item, onDone, onCancel }: { item: Item; onDone(msg: string): Promise<void>; onCancel(): void }) {
  const cny = item.asset === "CNY";
  const [amount, setAmount] = useState(Number(item.payableNow).toFixed(2));
  const [usdSpent, setUsdSpent] = useState("");
  const [provider, setProvider] = useState("bank");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  // 同一次登记重试时用同一个幂等键，不会记两笔
  const [key] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const max = Number(item.payableNow);
  const n = Number(amount);
  const ok = n > 0 && n <= max + 0.0001 && (!cny || Number(usdSpent) > 0);

  const [confirming, setConfirming] = useState(false);
  function submit(e: FormEvent) {
    e.preventDefault();
    setConfirming(true);
  }
  async function record() {
    setBusy(true);
    setError(null);
    try {
      const [, kind, id] = item.account.split(":");
      const r = await command<{ batchId: string }>(
        "settlements.record",
        {
          ...(kind === "supplier" ? { supplierId: id } : { carrier: id }),
          currency: item.asset,
          amount: n.toFixed(2),
          ...(cny ? { usdSpent: Number(usdSpent).toFixed(2) } : {}),
          ...(provider.trim() ? { provider: provider.trim() } : {}),
          ...(reference.trim() ? { reference: reference.trim() } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        },
        key,
      );
      await onDone(`已登记 ${r.batchId}：付给 ${partyName(item)} ${money(n.toFixed(2), item.asset)}`);
    } catch (err) {
      setConfirming(false);
      setError(explain(err));
      setBusy(false);
    }
  }

  return (
    <form className="panel decide" onSubmit={submit}>
      <h3>登记付款：{partyName(item)}</h3>
      <p className="xs muted">
        先在银行或 Airwallex 把钱转出去，再在这里登记。现在最多可登记 {money(item.payableNow, item.asset)}；还没确认收货的订单那部分（{money(item.held, item.asset)}）要等确认收货后才能付。
      </p>
      <div>
        <label htmlFor="pay-amt">付款金额（{cny ? "人民币" : "美元"}）</label>
        <input id="pay-amt" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required />
      </div>
      {cny && (
        <div>
          <label htmlFor="pay-usd">这笔人民币实际花了多少美元</label>
          <input id="pay-usd" inputMode="decimal" value={usdSpent} onChange={(e) => setUsdSpent(e.target.value)} required placeholder="按银行或 Airwallex 的换汇记录填" />
        </div>
      )}
      <div>
        <label htmlFor="pay-via">付款渠道</label>
        <input id="pay-via" value={provider} onChange={(e) => setProvider(e.target.value)} maxLength={32} />
      </div>
      <div>
        <label htmlFor="pay-ref">银行或 Airwallex 流水号（只存私密部分，不公开）</label>
        <input id="pay-ref" value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} />
      </div>
      <div>
        <label htmlFor="pay-note">备注（可选，不公开）</label>
        <input id="pay-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
      </div>
      <div style={{ display: "flex", gap: "0.5rem" }}>
        {confirming ? (
          <ConfirmBar
            message={`确认已经付给 ${partyName(item)} ${money((n || 0).toFixed(2), item.asset)}？\n登记后只能另记调整，不能删除。`}
            confirmLabel="确认登记"
            busy={busy}
            onConfirm={() => void record()}
            onCancel={() => setConfirming(false)}
          />
        ) : (
          <button disabled={busy || !ok}>{`登记已付 ${money((n || 0).toFixed(2), item.asset)}`}</button>
        )}
        <button type="button" className="quiet" onClick={onCancel} disabled={busy}>
          取消
        </button>
      </div>
      {error && <p className="error">{error}</p>}
      <p className="xs faint">实际花的美元和当初预留的差额（汇率波动）计入经营预算，平台利润仍为 0。</p>
    </form>
  );
}

export function Payables() {
  const { data, error, reload } = useLoad(() => query<{ items: Item[] }>("admin.payables"), []);
  const history = useLoad(() => query<{ items: Settlement[] }>("settlements.list"), []);
  const [paying, setPaying] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const owed = (data?.items ?? []).filter((i) => Number(i.posted) !== 0 || Number(i.pending) !== 0);
  const nameOf = new Map((data?.items ?? []).map((i) => [i.party, partyName(i)]));
  const current = owed.find((i) => i.account === paying);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>应付结算</h1>
          <p className="muted">平台收款后欠商家和物流商的钱。商家按出厂价的原币（人民币）记账，汇率波动由经营预算承担。</p>
        </div>
      </div>
      <p className="notice" style={{ marginBottom: "1rem" }}>
        每周结算一次：每周一会给管理员发"本周可结算"清单。付款先在线下完成（银行或 Airwallex），再在这里登记。只有已确认收货、过了 15 天售后期、没有未结束售后申请的订单那部分可以付；Airwallex 接通（docs/07 A3）后再改为自动付款。
      </p>
      {done && <p className="notice ok">{done}</p>}
      {error && <p className="error">{error}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>收款方</th>
              <th className="r">应付总额</th>
              <th className="r">待确认收货</th>
              <th className="r">现在可付</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {owed.map((i) => (
              <tr key={i.account}>
                <td>
                  {i.party.startsWith("supplier:") ? <Link to={`/suppliers/${i.party.slice(9)}`}>{partyName(i)}</Link> : partyName(i)}
                  <div className="xs faint">
                    <code>{i.account}</code>
                  </div>
                </td>
                <td className="r num">{money(i.posted, i.asset)}</td>
                <td className="r num faint">{Number(i.held) ? money(i.held, i.asset) : "—"}</td>
                <td className="r num">{Number(i.payableNow) ? <strong>{money(i.payableNow, i.asset)}</strong> : "—"}</td>
                <td className="r">
                  <button className="small" disabled={!(Number(i.payableNow) > 0)} onClick={() => (setPaying(i.account), setDone(null))}>
                    登记付款
                  </button>
                </td>
              </tr>
            ))}
            {data && owed.length === 0 && (
              <tr>
                <td colSpan={5} className="empty">
                  目前没有应付款
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="xs faint" style={{ marginTop: "0.5rem" }}>
        余额为负表示商家欠平台（例如商家责任退款扣款超过了应付），会从后续结算中扣回。
      </p>

      {current && (
        <div style={{ marginTop: "1.5rem", maxWidth: "36rem" }}>
          <RecordPayout
            key={current.account}
            item={current}
            onCancel={() => setPaying(null)}
            onDone={async (msg) => {
              setPaying(null);
              setDone(msg);
              await Promise.all([reload(), history.reload()]);
            }}
          />
        </div>
      )}

      <h2 style={{ marginTop: "2rem" }}>已登记的付款</h2>
      {history.error && <p className="error">{history.error}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>时间</th>
              <th>收款方</th>
              <th className="r">金额</th>
              <th className="r">花费美元</th>
              <th>渠道 · 流水号</th>
              <th>登记人</th>
            </tr>
          </thead>
          <tbody>
            {(history.data?.items ?? []).map((s) => (
              <tr key={s.seq}>
                <td>
                  {when(s.at)}
                  <div className="xs faint">
                    <code>{s.batchId}</code> · 账本 #{s.seq}
                  </div>
                </td>
                <td>{nameOf.get(s.party) ?? s.party}</td>
                <td className="r num">{money(s.amount, s.currency)}</td>
                <td className="r num">{s.usdSpent ? usd(s.usdSpent) : "—"}</td>
                <td>
                  {s.provider ?? "—"}
                  {s.reference && <> · {s.reference}</>}
                  {s.note && <div className="xs faint">{s.note}</div>}
                </td>
                <td className="xs">{s.by}</td>
              </tr>
            ))}
            {history.data && history.data.items.length === 0 && (
              <tr>
                <td colSpan={6} className="empty">
                  还没有登记过付款
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
