import { useState } from "react";
import { command, explain } from "../api";
import { MARKETS } from "../labels";
import { useSession } from "../session";

type Mode = "platform" | "own" | "none";
type Own = { firstWeightKg: string; firstPrice: string; stepWeightKg: string; stepPrice: string; handlingDays: string; transitDaysMin: string; transitDaysMax: string };
const EMPTY: Own = { firstWeightKg: "0.5", firstPrice: "", stepWeightKg: "0.5", stepPrice: "", handlingDays: "2", transitDaysMin: "7", transitDaysMax: "15" };

/** 运费：每个国家选平台物流（4PX 按实际报价）或自己发货（填运费表），不发就不卖到那里 */
export function Shipping() {
  const { supplier, refresh } = useSession();
  const s = supplier!;
  return (
    <>
      <div className="page-head">
        <h1>运费</h1>
      </div>
      <p className="muted" style={{ marginBottom: "1rem" }}>
        买家付的运费就是实际成本加支付手续费，平台不加价。没设置的国家，买家看不到你的商品。
      </p>
      {MARKETS.map((m) => (
        <MarketRow key={m.code} market={m.code} name={m.name} supplierId={s.supplierId} current={s.shipping.find((x) => x.market === m.code)?.rule ?? null} onSaved={refresh} />
      ))}
    </>
  );
}

function MarketRow({ market, name, supplierId, current, onSaved }: { market: string; name: string; supplierId: string; current: Record<string, unknown> | null; onSaved(): Promise<void> }) {
  const initial: Mode = !current ? "none" : current.mode === "platform" ? "platform" : "own";
  const [mode, setMode] = useState<Mode>(initial);
  const [own, setOwn] = useState<Own>(current && current.mode !== "platform" ? (Object.fromEntries(Object.keys(EMPTY).map((k) => [k, String(current[k] ?? "")])) as Own) : EMPTY);
  const [handling, setHandling] = useState(String(current?.handlingDays ?? "2"));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      if (mode === "none") {
        if (current) await command("supplier.removeShipping", { supplierId, market });
      } else if (mode === "platform") {
        await command("supplier.setShipping", { supplierId, market, rule: { mode: "platform", carrier: "4px", handlingDays: Number(handling) } });
      } else {
        await command("supplier.setShipping", {
          supplierId,
          market,
          rule: {
            currency: "CNY",
            firstWeightKg: own.firstWeightKg,
            firstPrice: own.firstPrice,
            stepWeightKg: own.stepWeightKg,
            stepPrice: own.stepPrice,
            handlingDays: Number(own.handlingDays),
            transitDaysMin: Number(own.transitDaysMin),
            transitDaysMax: Number(own.transitDaysMax),
          },
        });
      }
      await onSaved();
      setMsg("已保存");
    } catch (e) {
      setMsg(explain(e));
    } finally {
      setBusy(false);
    }
  }

  const set = (k: keyof Own) => (e: React.ChangeEvent<HTMLInputElement>) => setOwn({ ...own, [k]: e.target.value });
  const num = { inputMode: "decimal" as const };

  return (
    <section className="market" aria-labelledby={`m-${market}`}>
      <h2 id={`m-${market}`}>发往{name}</h2>
      <div className="choices" role="radiogroup">
        {(
          [
            ["platform", "平台物流（4PX）"],
            ["own", "自己发货"],
            ["none", "暂不发"],
          ] as [Mode, string][]
        ).map(([v, t]) => (
          <label key={v}>
            <input type="radio" name={`mode-${market}`} checked={mode === v} onChange={() => setMode(v)} />
            {t}
          </label>
        ))}
      </div>
      {mode === "platform" && (
        <div className="field" style={{ maxWidth: 240 }}>
          <label htmlFor={`h-${market}`}>收到订单后几天内交给 4PX</label>
          <input id={`h-${market}`} {...num} value={handling} onChange={(e) => setHandling(e.target.value)} />
          <p className="muted small" style={{ marginTop: "0.4rem" }}>运费按 4PX 实时报价，由平台直接付给 4PX。</p>
        </div>
      )}
      {mode === "own" && (
        <>
          <div className="row">
            <div className="field">
              <label>首重（千克）</label>
              <input {...num} value={own.firstWeightKg} onChange={set("firstWeightKg")} />
            </div>
            <div className="field">
              <label>首重运费（元）</label>
              <input {...num} value={own.firstPrice} onChange={set("firstPrice")} />
            </div>
            <div className="field">
              <label>续重每（千克）</label>
              <input {...num} value={own.stepWeightKg} onChange={set("stepWeightKg")} />
            </div>
            <div className="field">
              <label>续重运费（元）</label>
              <input {...num} value={own.stepPrice} onChange={set("stepPrice")} />
            </div>
            <div className="field">
              <label>备货天数</label>
              <input {...num} value={own.handlingDays} onChange={set("handlingDays")} />
            </div>
            <div className="field">
              <label>运输天数（最少–最多）</label>
              <div className="row">
                <input {...num} aria-label="最少" value={own.transitDaysMin} onChange={set("transitDaysMin")} />
                <input {...num} aria-label="最多" value={own.transitDaysMax} onChange={set("transitDaysMax")} />
              </div>
            </div>
          </div>
        </>
      )}
      <button className="quiet" onClick={save} disabled={busy || (mode === "own" && (!own.firstPrice || !own.stepPrice)) || (mode === "none" && !current)}>
        {busy ? "正在保存…" : `保存${name}运费`}
      </button>
      {msg && <span className="small muted" style={{ marginLeft: "0.75rem" }}>{msg}</span>}
    </section>
  );
}
