import { computeZeroProfitPrice } from "@maollar/shared";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@maollar/brand/fonts.css";
import "@maollar/brand/tokens.css";
import "./styles.css";
import { COPY, type Lang } from "./content";

/**
 * about.maollar.com：猫楽商城介绍页（静态）。maollar.com 暂时保留不动。
 * 首屏的价格拆解用商城真实的定价公式现算（packages/shared），不是写死的数字。
 */
const SOURCE = "https://github.com/mdmoto/maollar";
const LEDGER = import.meta.env.VITE_LEDGER_URL ?? "http://localhost:5176";

// 第 1 档：基金 10%、经营预算 5%，刷卡 2.9% + 0.30，出厂价 10 美元
const p = computeZeroProfitPrice({ costUsd: "10.00", fixedFeesUsd: "0.30", variableFeeBps: 290, fundRateBps: 1000, operatingRateBps: 500 });
const cents = (s: string | number) => Math.round(Number(s) * 100);
const fee = cents(Number(p.fixedFeesUsd) + Number(p.variableFeesUsd));
const fund = cents(p.fundReserveUsd);
const total = cents(p.priceUsd);
const factory = cents(p.costUsd);
// 展示到分：让四项相加正好等于售价，差额并入经营预算
const ops = total - factory - fee - fund;

function initialLang(): Lang {
  try {
    const s = localStorage.getItem("maollar.about.lang");
    if (s === "en" || s === "zh") return s;
  } catch {
    /* 忽略 */
  }
  return navigator.language.startsWith("zh") ? "zh" : "en";
}

function App() {
  const [lang, setLangState] = useState<Lang>(initialLang);
  const c = COPY[lang];
  useEffect(() => {
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    document.title = lang === "zh" ? "关于猫楽商城 · MaoMall" : "About MaoMall · 猫楽商城";
  }, [lang]);
  const setLang = (l: Lang) => {
    try {
      localStorage.setItem("maollar.about.lang", l);
    } catch {
      /* 忽略 */
    }
    setLangState(l);
  };
  const usd = (v: number) => `$${(v / 100).toFixed(2)}`;
  const rows: [string, number, string?][] = [
    [c.eqFactory, factory],
    [c.eqCard, fee],
    [c.eqFund, fund],
    [c.eqOps, ops],
    [c.eqProfit, 0, "profit"],
  ];

  return (
    <>
      <header className="bar">
        <span className="brand">
          <img src="/logo-64.png" alt="" width="34" height="34" />
          <span>
            MaoMall <span className="zh">猫楽商城</span>
          </span>
        </span>
        <div className="langs" role="group" aria-label="Language">
          <button type="button" aria-pressed={lang === "en"} onClick={() => setLang("en")}>
            English
          </button>
          <button type="button" aria-pressed={lang === "zh"} onClick={() => setLang("zh")} lang="zh-CN">
            中文
          </button>
        </div>
      </header>

      <main>
        <section className="hero">
          <div className="hero-text">
            <h1>{c.title}</h1>
            <p className="lede">{c.lede}</p>
            <p className="links">
              <a className="primary" href={LEDGER}>
                {c.ledger}
              </a>
              <a href={SOURCE}>{c.source}</a>
            </p>
          </div>
          <figure className="equation" aria-labelledby="eq-title">
            <figcaption id="eq-title">{c.eqTitle}</figcaption>
            <dl>
              {rows.map(([label, v, cls], i) => (
                <div key={label} className={cls ?? ""}>
                  <dt>
                    <span className="op" aria-hidden="true">
                      {i === 0 ? "" : "+"}
                    </span>
                    {label}
                  </dt>
                  <dd className="num">{usd(v)}</dd>
                </div>
              ))}
              <div className="total">
                <dt>
                  <span className="op" aria-hidden="true">
                    =
                  </span>
                  {c.eqTotal}
                </dt>
                <dd className="num">{usd(total)}</dd>
              </div>
            </dl>
            <p className="note">{c.eqNote}</p>
          </figure>
        </section>

        <section className="block" aria-labelledby="how">
          <h2 id="how">{c.howTitle}</h2>
          <ol className="flow">
            {c.how.map(([h, t]) => (
              <li key={h}>
                <h3>{h}</h3>
                <p>{t}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className="block split" aria-labelledby="ai">
          <h2 id="ai">{c.aiTitle}</h2>
          <p>{c.ai}</p>
        </section>

        <section className="block split" aria-labelledby="ledger">
          <h2 id="ledger">{c.ledgerTitle}</h2>
          <div>
            <p>{c.ledgerText}</p>
            <p className="more">
              <a href={LEDGER}>{c.ledger}</a>
            </p>
          </div>
        </section>

        <section className="block split" aria-labelledby="coin">
          <h2 id="coin">{c.coinTitle}</h2>
          <div>
            <p>{c.coin}</p>
            <p className="rule">{c.coinRule}</p>
          </div>
        </section>

        <section className="block split" aria-labelledby="factory">
          <h2 id="factory">{c.factoryTitle}</h2>
          <p>{c.factory}</p>
        </section>

        <section className="block split" aria-labelledby="status">
          <h2 id="status">
            {c.statusTitle}
            <span className="when">{c.statusNote}</span>
          </h2>
          <ul className="status">
            {c.status.map(([k, t]) => (
              <li key={t} className={k}>
                <span className="tag">{k === "built" ? c.built : k === "demo" ? c.demo : c.notYet}</span>
                <span>{t}</span>
              </li>
            ))}
          </ul>
        </section>
      </main>

      <footer>
        <span>MaoMall · 猫楽商城</span>
        <span>
          {c.footer} <a href={SOURCE}>{c.source}</a>
        </span>
      </footer>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
