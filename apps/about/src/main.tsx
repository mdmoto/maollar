import { StrictMode, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "@maollar/brand/fonts.css";
import "@maollar/brand/tokens.css";
import "./styles.css";
import { COPY, type Copy, type Lang } from "./content";
import { compactUsd, DEMO, FUND, REWARDS, usd } from "./model";

/**
 * about.maollar.com：猫楽商城介绍页（给投资人和客户）。maollar.com 暂时保留不动。
 * 页面上的价格、猫币、基金数字都由 packages/shared 的真实规则现算。
 * 动画只在进入视口时播放一次；系统设置了"减少动态效果"时直接显示最终状态。
 */
const SOURCE = "https://github.com/mdmoto/maollar";
const LEDGER = import.meta.env.VITE_LEDGER_URL ?? "http://localhost:5176";

const reduceMotion = () => {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
};

function useInView<T extends Element>(threshold = 0.25) {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (reduceMotion() || !("IntersectionObserver" in window)) {
      setSeen(true);
      return;
    }
    const io = new IntersectionObserver(
      ([e]) => {
        if (e?.isIntersecting) {
          setSeen(true);
          io.disconnect();
        }
      },
      { threshold },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [threshold]);
  return [ref, seen] as const;
}

/** 固定种子的伪随机十六进制，用来画示意哈希（每次加载都一样） */
function hexStream(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    // mulberry32
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (n: number) => {
    let out = "";
    for (let i = 0; i < n; i++) out += "0123456789abcdef"[Math.floor(next() * 16)];
    return out;
  };
}

function initialLang(): Lang {
  try {
    const s = localStorage.getItem("maollar.about.lang");
    if (s === "en" || s === "zh") return s;
  } catch {
    /* 忽略 */
  }
  return navigator.language.startsWith("zh") ? "zh" : "en";
}

const fmt = (n: number, lang: Lang) => n.toLocaleString(lang === "zh" ? "zh-CN" : "en-US");
const d = (ms: number) => ({ "--d": `${ms}ms` }) as CSSProperties;

function App() {
  const [lang, setLangState] = useState<Lang>(initialLang);
  const c = COPY[lang];
  useEffect(() => {
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    document.title = lang === "zh" ? "猫楽商城 · 关于我们" : "About MaoMall · 猫楽商城";
  }, [lang]);
  const setLang = (l: Lang) => {
    setLangState(l);
    try {
      localStorage.setItem("maollar.about.lang", l);
    } catch {
      /* 忽略 */
    }
  };

  return (
    <>
      <Header c={c} lang={lang} setLang={setLang} />
      <main>
        <Hero c={c} lang={lang} />
        <Pillars c={c} />
        <Price c={c} />
        <AiNative c={c} />
        <Coin c={c} lang={lang} />
        <Fund c={c} />
        <Ledger c={c} />
        <Roadmap c={c} />
      </main>
      <Footer c={c} />
    </>
  );
}

function Header({ c, lang, setLang }: { c: Copy; lang: Lang; setLang: (l: Lang) => void }) {
  return (
    <header className="top">
      <a className="mark" href="#top">
        <img src="/logo-64.png" alt="" width="32" height="32" />
        <span>{lang === "zh" ? "猫楽商城" : "MaoMall"}</span>
      </a>
      <nav aria-label={lang === "zh" ? "页面导航" : "Sections"}>
        <a href="#pillars">{c.nav.pillars}</a>
        <a href="#price">{c.nav.price}</a>
        <a href="#ai">{c.nav.ai}</a>
        <a href="#coin">{c.nav.coin}</a>
        <a href="#fund">{c.nav.fund}</a>
        <a href="#ledger">{c.nav.ledger}</a>
        <a href="#roadmap">{c.nav.roadmap}</a>
      </nav>
      <div className="top-end">
        <button type="button" className="lang" onClick={() => setLang(lang === "zh" ? "en" : "zh")} aria-label={lang === "zh" ? "Switch to English" : "切换到中文"}>
          {lang === "zh" ? "EN" : "中文"}
        </button>
        <a className="btn btn-small" href={LEDGER}>
          {c.nav.cta}
        </a>
      </div>
    </header>
  );
}

/* ---------- 首屏：AI 下单演示 ---------- */

const EVENT_TYPES = ["OrderPlaced", "PaymentCaptured", "FundReserved", "MaocoinIssued", "OrderShipped", "DeliveryConfirmed", "TreeHeadAnchored", "ExchangeSettled"];
const STREAM = (() => {
  const hex = hexStream(20261203);
  return Array.from({ length: 36 }, (_, i) => {
    const t = EVENT_TYPES[(i * 5 + 3) % EVENT_TYPES.length]!;
    return `#${String(148 + i).padStart(6, "0")}  ${t.padEnd(18, " ")}${hex(8)}…${hex(4)}`;
  });
})();

function Hero({ c, lang }: { c: Copy; lang: Lang }) {
  return (
    <section className="hero night" id="top">
      <div className="stream" aria-hidden="true">
        <div>
          {[...STREAM, ...STREAM].map((l, i) => (
            <span key={i}>{l}</span>
          ))}
        </div>
      </div>
      <div className="wrap hero-grid">
        <div className="hero-copy">
          <p className="slogan">{c.hero.slogan}</p>
          <h1>
            <span>{c.hero.title[0]}</span>
            <span className="h1-accent">{c.hero.title[1]}</span>
          </h1>
          <p className="lede">{c.hero.lede}</p>
          <div className="actions">
            <a className="btn" href={LEDGER}>
              {c.hero.primary}
            </a>
            <a className="btn btn-ghost" href="#pillars">
              {c.hero.secondary}
            </a>
          </div>
        </div>
        <AgentDemo c={c} lang={lang} />
      </div>
    </section>
  );
}

const DEMO_STEPS = [500, 1500, 2500, 3400, 4300, 4700, 5100, 5500, 6200, 7300, 8200];

function AgentDemo({ c, lang }: { c: Copy; lang: Lang }) {
  const [step, setStep] = useState(0);
  const [run, setRun] = useState(0);
  useEffect(() => {
    if (reduceMotion()) {
      setStep(DEMO_STEPS.length);
      return;
    }
    setStep(0);
    const timers = DEMO_STEPS.map((ms, i) => window.setTimeout(() => setStep(i + 1), ms));
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [run]);
  const on = (k: number) => (step >= k ? " on" : "");
  const t = c.demo;
  const totalWithShipping = DEMO.price + DEMO.shipping;

  return (
    <figure className="demo" aria-label={t.title}>
      <figcaption className="demo-bar">
        <span className="dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span>{t.title}</span>
        <button type="button" onClick={() => setRun((r) => r + 1)} disabled={step < DEMO_STEPS.length}>
          {t.replay}
        </button>
      </figcaption>
      <div className="demo-body" aria-live="off">
        <div className={"msg msg-you" + on(1)}>
          <b>{t.you}</b>
          <p>{t.ask}</p>
        </div>
        <div className={"call" + on(2)}>
          <span className="prompt">›</span> catalog.search <span className="arg">{'{ "q": "bamboo cutting board", "limit": 20 }'}</span>
        </div>
        <div className={"call-out" + on(3)}>← {t.searching}</div>
        <div className={"call" + on(4)}>
          <span className="prompt">›</span> orders.quote <span className="arg">{'{ "items": [{ "skuId": "sku_bcb24", "qty": 1 }], "market": "US", "postalCode": "90012" }'}</span>
        </div>
        <div className={"receipt" + on(5)}>
          <p className="r-head">{t.receipt}</p>
          <Row k={t.factory} v={usd(DEMO.factory)} cls={on(5)} />
          <Row k={t.card} v={usd(DEMO.card)} cls={on(6)} />
          <Row k={t.fund} v={usd(DEMO.fund)} cls={on(7) + " r-fund"} />
          <Row k={t.ops} v={usd(DEMO.ops)} cls={on(8)} />
          <Row k={t.profit} v={usd(DEMO.profit)} cls={on(9) + " r-profit"} />
          <Row k={t.shipping} v={usd(DEMO.shipping)} cls={on(9)} />
          <Row k={t.total} v={usd(totalWithShipping)} cls={on(9) + " r-total"} />
          <span className={"stamp" + on(9)} aria-hidden="true">
            $0.00
          </span>
        </div>
        <div className={"call" + on(10)}>
          <span className="prompt">›</span> orders.place <span className="arg">{'→ { "status": "awaiting_payment" }'}</span>
        </div>
        <div className={"msg msg-ai" + on(11)}>
          <b>{t.agent}</b>
          <p>{t.ordered}</p>
          <p className="earn">
            {t.reward} <strong>{fmt(DEMO.maocoin, lang)}</strong> {t.coin}
          </p>
        </div>
      </div>
      <p className="demo-note">{t.note}</p>
    </figure>
  );
}

function Row({ k, v, cls }: { k: string; v: string; cls: string }) {
  return (
    <p className={"r-row" + cls}>
      <span>{k}</span>
      <span className="num">{v}</span>
    </p>
  );
}

/* ---------- 三大特点 ---------- */

function Pillars({ c }: { c: Copy }) {
  return (
    <section className="pillars night" id="pillars">
      <div className="wrap">
        <h2 className="h2-wide">{c.pillars.title}</h2>
        <div className="pillar-row">
          {c.pillars.items.map((p) => (
            <article key={p.key} className={"pillar pillar-" + p.key}>
              <PillarGlyph kind={p.key} />
              <h3>{p.name}</h3>
              <p className="stat">{p.stat}</p>
              <p>{p.text}</p>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}

function PillarGlyph({ kind }: { kind: string }) {
  if (kind === "ai")
    return (
      <svg className="glyph" viewBox="0 0 48 48" aria-hidden="true">
        <rect x="4" y="9" width="40" height="30" rx="5" />
        <path d="M13 20l6 4-6 4M23 29h11" />
      </svg>
    );
  if (kind === "zero")
    return (
      <svg className="glyph" viewBox="0 0 48 48" aria-hidden="true">
        <circle cx="24" cy="24" r="17" />
        <path d="M24 13v22M18 18.5c0-2.5 2.6-4 6-4s6 1.5 6 4-2.6 3.6-6 4.6-6 2.1-6 4.9 2.6 4 6 4 6-1.5 6-4" />
        <path className="slash" d="M10 38L38 10" />
      </svg>
    );
  return (
    <svg className="glyph" viewBox="0 0 48 48" aria-hidden="true">
      <ellipse cx="24" cy="14" rx="15" ry="6" />
      <path d="M9 14v10c0 3.3 6.7 6 15 6s15-2.7 15-6V14M9 24v10c0 3.3 6.7 6 15 6s15-2.7 15-6V24" />
    </svg>
  );
}

/* ---------- 零利润：每一美元的去向 ---------- */

function Price({ c }: { c: Copy }) {
  const [ref, seen] = useInView<HTMLDivElement>(0.4);
  const parts = [
    { key: "factory", label: c.price.parts.factory, cents: DEMO.factory },
    { key: "card", label: c.price.parts.card, cents: DEMO.card },
    { key: "fund", label: c.price.parts.fund, cents: DEMO.fund },
    { key: "ops", label: c.price.parts.ops, cents: DEMO.ops },
  ];
  const pct = (v: number) => `${((v / DEMO.price) * 100).toFixed(1)}%`;
  return (
    <section className="price paper" id="price">
      <div className="wrap">
        <h2>{c.price.title}</h2>
        <p className="lede">{c.price.lede}</p>
        <div ref={ref} className={"bar-wrap" + (seen ? " seen" : "")}>
          <div className="bar-top">
            <span className="bar-total num">{usd(DEMO.price)}</span>
          </div>
          <div className="bar" role="img" aria-label={parts.map((p) => `${p.label} ${usd(p.cents)}`).join(", ") + `, ${c.price.parts.profit} $0.00`}>
            {parts.map((p, i) => (
              <span key={p.key} className={"seg seg-" + p.key} style={{ ...d(i * 260), flexGrow: p.cents }} />
            ))}
          </div>
          <ul className="legend">
            {parts.map((p, i) => (
              <li key={p.key} style={d(300 + i * 260)}>
                <i className={"sw seg-" + p.key} />
                <span>{p.label}</span>
                <span className="num">{usd(p.cents)}</span>
                <span className="num pct">{pct(p.cents)}</span>
              </li>
            ))}
            <li className="legend-profit" style={d(1400)}>
              <i className="sw sw-zero" />
              <span>{c.price.parts.profit}</span>
              <span className="num">$0.00</span>
              <span className="num pct">0%</span>
            </li>
          </ul>
        </div>
        <p className="caption">{c.price.caption}</p>
      </div>
    </section>
  );
}

/* ---------- AI 原生 ---------- */

function AiNative({ c }: { c: Copy }) {
  const [ref, seen] = useInView<HTMLDivElement>(0.3);
  return (
    <section className="ai night" id="ai">
      <div className="wrap">
        <h2>{c.ai.title}</h2>
        <p className="lede">{c.ai.lede}</p>
        <div ref={ref} className={"flow" + (seen ? " seen" : "")}>
          <div className="flow-col">
            <p className="flow-h">{c.ai.you}</p>
            <ul className="agents">
              {c.ai.agents.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ul>
          </div>
          <div className="wire" aria-hidden="true">
            <i />
          </div>
          <div className="flow-col">
            <p className="flow-h">{c.ai.protocols}</p>
            <ul className="protos">
              {c.ai.protos.map((p, i) => (
                <li key={p.name} className={i === 0 ? "live" : ""}>
                  <span className="proto-name">{p.name}</span>
                  <span className="proto-state">{p.state}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="wire" aria-hidden="true">
            <i />
          </div>
          <div className="flow-col mall-col">
            <p className="flow-h">
              <img src="/logo-64.png" alt="" width="22" height="22" />
              {c.ai.mall}
            </p>
            <ul className="mall-items">
              {c.ai.mallItems.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          </div>
        </div>
        <div className="ai-lower">
          <ul className="guards">
            {c.ai.guards.map((g) => (
              <li key={g.h}>
                <h3>{g.h}</h3>
                <p>{g.p}</p>
              </li>
            ))}
          </ul>
          <Radar c={c} />
        </div>
      </div>
    </section>
  );
}

const RADAR_SAMPLE = [0.92, 0.86, 0.8, 0.95, 0.72, 0.88, 0.83];

function Radar({ c }: { c: Copy }) {
  const [ref, seen] = useInView<HTMLDivElement>(0.4);
  const n = c.ai.dims.length;
  const R = 92;
  const at = (i: number, r: number) => {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / n;
    return [150 + r * Math.cos(a), 135 + r * Math.sin(a)] as const;
  };
  const ring = (f: number) =>
    Array.from({ length: n }, (_, i) => at(i, R * f).map((v) => v.toFixed(1)).join(",")).join(" ");
  const shape = RADAR_SAMPLE.map((v, i) => at(i, R * v).map((x) => x.toFixed(1)).join(",")).join(" ");
  return (
    <div ref={ref} className={"radar" + (seen ? " seen" : "")}>
      <div className="radar-head">
        <h3>{c.ai.quality}</h3>
        <span className="soon">{c.ai.qualityState}</span>
      </div>
      <p>{c.ai.qualityText}</p>
      <svg viewBox="0 0 300 270" role="img" aria-label={`${c.ai.quality}: ${c.ai.dims.join(", ")} (${c.ai.sample})`}>
        {[0.25, 0.5, 0.75, 1].map((f) => (
          <polygon key={f} className="r-ring" points={ring(f)} />
        ))}
        {c.ai.dims.map((_, i) => {
          const [x, y] = at(i, R);
          return <line key={i} className="r-axis" x1="150" y1="135" x2={x} y2={y} />;
        })}
        <polygon className="r-shape" points={shape} />
        {c.ai.dims.map((label, i) => {
          const [x, y] = at(i, R + 22);
          return (
            <text key={label} x={x} y={y} textAnchor={Math.abs(x - 150) < 8 ? "middle" : x > 150 ? "start" : "end"} dominantBaseline="middle">
              {label}
            </text>
          );
        })}
      </svg>
      <p className="sample">{c.ai.sample}</p>
    </div>
  );
}

/* ---------- 猫币：购物即挖矿 ---------- */

function Coin({ c, lang }: { c: Copy; lang: Lang }) {
  return (
    <section className="coin paper" id="coin">
      <div className="wrap">
        <h2>{c.coin.title}</h2>
        <p className="lede">{c.coin.lede}</p>
        <ol className="track">
          {c.coin.flow.map((s, i) => (
            <li key={s}>
              <span className="track-n">{i + 1}</span>
              <span>{s}</span>
            </li>
          ))}
        </ol>
        <p className="status">{c.coin.status}</p>
        <div className="charts">
          <Chart
            title={c.coin.chart1}
            xTitle={c.coin.chart1x}
            xLabels={REWARDS.map((r) => compactUsd(r.upToUsd, lang))}
            values={REWARDS.map((r) => r.perUsd)}
            yFmt={(v) => fmt(Math.round(v), lang)}
            step
            first={`${fmt(REWARDS[0]!.perUsd, lang)}`}
          />
          <Chart
            title={c.coin.chart2}
            xTitle={c.coin.chart2x}
            xLabels={FUND.map((f) => (f.gmvUsd === 0 ? "0" : compactUsd(f.gmvUsd, lang)))}
            values={FUND.map((f) => f.fundUsd)}
            yFmt={(v) => (lang === "zh" ? `$${compactUsd(v, lang)}` : compactUsd(v, lang))}
            note={c.coin.chart2note}
            tone="fund"
          />
        </div>
      </div>
    </section>
  );
}

function niceMax(v: number) {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

function Chart(props: {
  title: string;
  xTitle: string;
  xLabels: string[];
  values: number[];
  yFmt: (v: number) => string;
  step?: boolean;
  first?: string;
  note?: string;
  tone?: "fund";
}) {
  const [ref, seen] = useInView<HTMLElement>(0.35);
  const W = 560;
  const H = 300;
  const L = 58;
  const Rm = 16;
  const T = 24;
  const B = 52;
  const n = props.values.length;
  const max = niceMax(Math.max(...props.values));
  const x = (i: number) => L + (i * (W - L - Rm)) / (n - 1);
  const y = (v: number) => T + (1 - v / max) * (H - T - B);
  let line = `M${x(0)},${y(props.values[0]!)}`;
  props.values.forEach((v, i) => {
    if (i === 0) return;
    line += props.step ? ` H${x(i)} V${y(v)}` : ` L${x(i)},${y(v)}`;
  });
  if (props.step) line += ` H${x(n - 1) + 0.01}`;
  const area = `${line} V${y(0)} H${x(0)} Z`;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * max);
  // 从最后一个里程碑往前隔几个标一次，避免末尾的标签挤在一起
  const labelEvery = n > 12 ? 3 : 2;
  const showLabel = (i: number) => (n - 1 - i) % labelEvery === 0;
  return (
    <figure ref={ref} className={"chart" + (props.tone ? " chart-" + props.tone : "") + (seen ? " seen" : "")}>
      <figcaption>{props.title}</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${props.title}: ${props.values.map((v, i) => `${props.xLabels[i]} ${props.yFmt(v)}`).join("; ")}`}>
        {ticks.map((t) => (
          <g key={t}>
            <line className="grid" x1={L} x2={W - Rm} y1={y(t)} y2={y(t)} />
            <text className="tick" x={L - 8} y={y(t)} textAnchor="end" dominantBaseline="middle">
              {props.yFmt(t)}
            </text>
          </g>
        ))}
        {props.xLabels.map((lab, i) =>
          showLabel(i) ? (
            <text key={i} className="tick" x={x(i)} y={H - B + 18} textAnchor="middle">
              {lab}
            </text>
          ) : null,
        )}
        <text className="axis-title" x={(L + W - Rm) / 2} y={H - 8} textAnchor="middle">
          {props.xTitle}
        </text>
        <path className="area" d={area} />
        <path className="line" d={line} pathLength={1} />
        {props.first ? (
          <g className="callout">
            <circle cx={x(0)} cy={y(props.values[0]!)} r="5" />
            <text x={x(0) + 12} y={y(props.values[0]!) - 10}>
              {props.first}
            </text>
          </g>
        ) : (
          <circle className="end-dot" cx={x(n - 1)} cy={y(props.values[n - 1]!)} r="5" />
        )}
      </svg>
      {props.note ? <p className="chart-note">{props.note}</p> : null}
    </figure>
  );
}

/* ---------- 猫刀基金 ---------- */

function Fund({ c }: { c: Copy }) {
  const [ref, seen] = useInView<HTMLDivElement>(0.3);
  const N = c.fund.nodes;
  const E = c.fund.edges;
  const box = (x: number, y: number, label: string, cls = "") => (
    <g className={"node " + cls}>
      <rect x={x} y={y} width="170" height="52" rx="10" />
      <text x={x + 85} y={y + 27} textAnchor="middle" dominantBaseline="middle">
        {label}
      </text>
    </g>
  );
  return (
    <section className="fund night" id="fund">
      <div className="wrap fund-grid">
        <div>
          <h2>{c.fund.title}</h2>
          <p className="lede">{c.fund.lede}</p>
          <ul className="fund-points">
            {c.fund.points.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
        <div ref={ref} className={"diagram" + (seen ? " seen" : "")}>
          <svg viewBox="0 0 650 470" role="img" aria-label={c.fund.points.join(" ")}>
            <defs>
              <marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" className="arrowhead" />
              </marker>
            </defs>
            {/* 实线：规则已写进代码 */}
            <path className="edge" d="M185,96 H240" markerEnd="url(#arr)" pathLength={1} style={d(0)} />
            <path className="edge" d="M410,96 H435" markerEnd="url(#arr)" pathLength={1} style={d(300)} />
            <path className="edge" d="M100,122 V318" markerEnd="url(#arr)" pathLength={1} style={d(600)} />
            {/* 虚线：长期目标 */}
            <path className="edge aim" d="M545,122 V318" markerEnd="url(#arr)" style={d(900)} />
            <path className="edge aim" d="M590,318 C640,250 640,190 590,122" markerEnd="url(#arr)" style={d(1100)} />
            <path className="edge aim" d="M185,358 C320,330 470,250 480,122" markerEnd="url(#arr)" style={d(1300)} />
            <path className="edge aim" d="M520,70 C480,20 380,20 340,70" markerEnd="url(#arr)" style={d(1500)} />
            <text className="elabel" x="212" y="82" textAnchor="middle">
              {E.buy}
            </text>
            <text className="elabel" x="432" y="150" textAnchor="end">
              {E.flow}
            </text>
            <text className="elabel" x="112" y="225">
              {E.coin}
            </text>
            <text className="elabel aim" x="535" y="292" textAnchor="end">
              {E.grow}
            </text>
            <text className="elabel aim" x="300" y="250" textAnchor="middle">
              {E.own}
            </text>
            <text className="elabel aim" x="430" y="22" textAnchor="middle">
              {E.hold}
            </text>
            {box(15, 70, N.buyers)}
            {box(240, 70, N.mall, "mall")}
            {box(440, 70, N.fund, "fundnode")}
            {box(440, 322, N.invest)}
            {box(15, 322, N.holders)}
            <g className="key" transform="translate(15,430)">
              <line x1="0" x2="34" y1="10" y2="10" className="edge-key" />
              <text x="44" y="10" dominantBaseline="middle">
                {c.fund.legend.solid}
              </text>
              <line x1="230" x2="264" y1="10" y2="10" className="edge-key aim" />
              <text x="274" y="10" dominantBaseline="middle">
                {c.fund.legend.dashed}
              </text>
            </g>
          </svg>
        </div>
      </div>
    </section>
  );
}

/* ---------- 公开账本：默克尔树与链上锚定 ---------- */

function Ledger({ c }: { c: Copy }) {
  const [ref, seen] = useInView<HTMLDivElement>(0.35);
  const hex = hexStream(147);
  const leaves = c.ledger.events.map((e, i) => ({ e, x: 20 + i * 122, h: hex(4) }));
  const l1 = [0, 1, 2].map((k) => ({ x: 20 + 61 + k * 244, h: hex(4) }));
  const l2 = [{ x: (l1[0]!.x + l1[1]!.x) / 2, h: hex(4) }, { x: l1[2]!.x, h: hex(4) }];
  const root = { x: (l2[0]!.x + l2[1]!.x) / 2, h: hex(8) };
  const NW = 108;
  const center = (x: number) => x + NW / 2;
  return (
    <section className="ledger paper" id="ledger">
      <div className="wrap">
        <h2>{c.ledger.title}</h2>
        <p className="lede">{c.ledger.lede}</p>
        <div ref={ref} className={"tree-wrap" + (seen ? " seen" : "")}>
          <svg className="tree" viewBox="0 0 760 360" role="img" aria-label={`${c.ledger.events.join(", ")} → ${c.ledger.root} → ${c.ledger.chain}`}>
            {leaves.map((lf, i) => (
              <path key={"a" + i} className="t-edge" pathLength={1} d={`M${center(lf.x)},280 V250 H${center(l1[Math.floor(i / 2)]!.x)} V226`} style={d(900 + i * 60)} />
            ))}
            {l1.map((n, i) => (
              <path key={"b" + i} className="t-edge" pathLength={1} d={`M${center(n.x)},186 V164 H${center(l2[i < 2 ? 0 : 1]!.x)} V142`} style={d(1500 + i * 60)} />
            ))}
            {l2.map((n, i) => (
              <path key={"c" + i} className="t-edge" pathLength={1} d={`M${center(n.x)},102 V84 H${center(root.x)} V64`} style={d(2000 + i * 60)} />
            ))}
            <path className="t-edge t-chain" pathLength={1} d={`M${center(root.x) + 70},40 H600`} markerEnd="url(#arr2)" style={d(2600)} />
            <defs>
              <marker id="arr2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
                <path d="M0,0 L10,5 L0,10 z" className="arrowhead2" />
              </marker>
            </defs>
            {leaves.map((lf, i) => (
              <g key={"l" + i} className="t-leaf" style={d(i * 120)}>
                <rect x={lf.x} y={280} width={NW} height="56" rx="8" />
                <text x={center(lf.x)} y={302} textAnchor="middle">
                  {lf.e}
                </text>
                <text className="hash" x={center(lf.x)} y={322} textAnchor="middle">
                  {lf.h}…
                </text>
              </g>
            ))}
            {l1.map((n, i) => (
              <Hnode key={"m" + i} x={n.x} y={186} w={NW} h={n.h} delay={1200 + i * 80} />
            ))}
            {l2.map((n, i) => (
              <Hnode key={"n" + i} x={n.x} y={102} w={NW} h={n.h} delay={1800 + i * 80} />
            ))}
            <g className="t-root" style={d(2300)}>
              <rect x={center(root.x) - 70} y={16} width="140" height="48" rx="10" />
              <text x={center(root.x)} y={35} textAnchor="middle">
                {c.ledger.root}
              </text>
              <text className="hash" x={center(root.x)} y={53} textAnchor="middle">
                {root.h}…
              </text>
            </g>
            <g className="t-sol" style={d(2900)}>
              <rect x={604} y={14} width="140" height="52" rx="10" />
              <text x={674} y={36} textAnchor="middle">
                Solana
              </text>
              <text className="hash" x={674} y={54} textAnchor="middle">
                {c.ledger.chain}
              </text>
            </g>
          </svg>
        </div>
        <div className="ledger-cta">
          <a className="btn" href={LEDGER}>
            {c.ledger.cta}
          </a>
          <span>{c.ledger.verify}</span>
        </div>
      </div>
    </section>
  );
}

function Hnode({ x, y, w, h, delay }: { x: number; y: number; w: number; h: string; delay: number }) {
  return (
    <g className="t-node" style={d(delay)}>
      <rect x={x} y={y} width={w} height="40" rx="8" />
      <text className="hash" x={x + w / 2} y={y + 21} textAnchor="middle" dominantBaseline="middle">
        {h}…
      </text>
    </g>
  );
}

/* ---------- 路线图 ---------- */

function Roadmap({ c }: { c: Copy }) {
  const kinds = ["done", "now", "next"];
  return (
    <section className="roadmap night" id="roadmap">
      <div className="wrap">
        <h2>{c.roadmap.title}</h2>
        <ol className="road">
          {c.roadmap.cols.map((col, i) => (
            <li key={col.h} className={"stage stage-" + kinds[i]}>
              <span className="stage-dot" aria-hidden="true" />
              <h3>{col.h}</h3>
              <p className="when">{col.when}</p>
              <ul>
                {col.items.map((it) => (
                  <li key={it}>{it}</li>
                ))}
              </ul>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function Footer({ c }: { c: Copy }): ReactNode {
  return (
    <footer className="foot night">
      <div className="wrap foot-row">
        <span className="mark">
          <img src="/logo-64.png" alt="" width="28" height="28" />
          <span>猫楽商城 MaoMall</span>
        </span>
        <span>
          <a href={SOURCE}>{c.footer.source}</a> · {c.footer.license}
        </span>
        <a href={LEDGER}>{c.footer.ledger}</a>
        <span>© 2026</span>
      </div>
    </footer>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
