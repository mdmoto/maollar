import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@maollar/brand/fonts.css";
import "@maollar/brand/tokens.css";
import "./styles.css";
import { MAX_BROWSER_EVENTS, verifyAnchor, type Step } from "./verify";

/**
 * 猫楽商城公开账本（docs/06 §13.6）：公开、只读、不需要登录。兑换在商城账户里完成，这里不做任何操作。
 * 页面上的每个数字都来自公开接口，任何人都可以用公开日志自己重算。
 */
const API = import.meta.env.VITE_API_BASE ?? "http://localhost:8787";
const SOURCE = "https://github.com/mdmoto/maollar";

type Summary = {
  usd: { fundReserve: string; operatingBudget: string; platformProfit: string };
  maocoin: { issued: string; tiersIssued: { tier: number; amount: string }[]; rewardedAvailable: string; rewardedFrozen: string; exchanging: string; exchangedOnchain: string };
  exchange: {
    network: string | null;
    mint: string | null;
    programId: string | null;
    reserveAddress: string | null;
    hotAddress: string | null;
    paused: boolean;
    pausedReason: string | null;
    pausedAt: string | null;
    limits: { minimum: string; perTx: string; perUserDay: string; platformDay: string };
    reconciliation: { at: string; ok: boolean; mintSupply: string; reserveBalance: string; hotBalance: string; ledgerOnchain: string; detail: { problems?: string[]; program?: { tiersMinted: number; totalBurned: string } } } | null;
  };
  log: { size: number; rootHash: string | null; signedAt: string | null };
  priceShown: boolean;
  price: { priceUsd: string; source: string; url: string | null; at: string; demo: boolean } | null;
};
type Ex = { exchangeId: string; amount: string; address: string; status: "requested" | "settled" | "failed"; requestedAt: string; txSignature: string | null };
type Rules = { currentTier: number; eligibleGmvUsd: string; tiers: { tier: number; fromUsd: string; toUsd: string; fundReserveBps: number; maocoinPerUsd: string }[] };

type Anchors = {
  keyId: string | null;
  publicKey: string | null;
  memoFormat: string;
  anchors: { network: string; treeSize: number; rootHash: string; txSignature: string; anchoredAt: string }[];
};

type Lang = "en" | "zh";
const T = {
  en: {
    title: "Public ledger",
    lede: "Every number on this page comes from MaoMall's append-only event log. Download the log and recompute any of them yourself.",
    profit: "Platform profit, all time",
    profitNote: "Prices are cost + card processing + fund reserve + operating budget. There is no profit line, and the database refuses any entry that would create one.",
    funds: "Money",
    fund: "Fund reserve",
    ops: "Operating budget",
    gmv: "Eligible sales so far",
    tier: "Current tier",
    maocoin: "Maocoin and MAO",
    issued: "MAO issued to tier pools",
    tierRow: "Tier {n}",
    available: "Rewards available to buyers",
    frozen: "Rewards waiting for delivery",
    exchanging: "Being exchanged now",
    exchanged: "Exchanged to MAO on-chain",
    exchange: "Exchange",
    network: "Network",
    devnet: "Solana Devnet (demo, no real assets)",
    localnet: "Local demo (no real assets)",
    off: "Exchange is not open",
    state: "Status",
    running: "Running",
    paused: "Paused since {at}: {reason}",
    limits: "Limits",
    limitsText: "{min}–{perTx} per exchange · {perDay} per person per 24 h · {platform} for everyone per 24 h",
    mint: "MAO mint address",
    program: "On-chain program",
    reserve: "Distribution vault (controlled by the program)",
    hot: "Exchange signer",
    recon: "Last reconciliation",
    reconOk: "Chain and ledger agree",
    reconBad: "Mismatch: exchange paused",
    supply: "On-chain supply",
    reserveBal: "Distribution vault balance",
    hotBal: "Transfer fees waiting to be burned",
    burned: "Burned so far (0.5% transfer fees)",
    chainTiers: "Tiers minted by the program",
    ledgerOnchain: "Ledger: exchanged",
    recent: "Recent exchanges",
    none: "No exchanges yet.",
    st_requested: "Sending",
    st_settled: "Sent",
    st_failed: "Returned",
    tx: "Transaction",
    price: "Secondary-market price",
    priceNote: "This price comes from third-party trading. MaoMall does not set it and does not buy MAO back.",
    priceNone: "MAO has no secondary-market price yet.",
    demo: "Demo data",
    source: "Source",
    anchors: "Anchored on Solana",
    anchorsLede: "The root hash of the event log is regularly written to Solana in a memo. Once it's there, the history before it can't be rewritten without everyone noticing.",
    anchorsNone: "Nothing anchored yet.",
    events: "{n} events",
    key: "Tree-head signing key {id}",
    verifyBtn: "Verify the latest anchor in this browser",
    verifyTooBig: "The log is too long to check in a browser. Use the public API with your own script.",
    s_download: "Downloaded {n} events and recomputed each leaf hash",
    s_root: "Recomputed Merkle root matches the anchored root",
    s_chain: "The memo on Solana holds the same root",
    s_chainSkip: "Local demo: there is no public chain to check",
    s_signature: "Latest tree head is signed by the published key",
    s_signatureSkip: "No signing key published yet",
    verify: "Check it yourself",
    verifyLog: "Event log head and signed root",
    verifyEntries: "Log entries",
    verifyRules: "Fee and tier rules",
    verifyCode: "Source code (AGPL-3.0)",
    logLine: "{n} events · root {root}",
    footer: "MaoMall is open source under AGPL-3.0.",
    code: "Source code",
    loading: "Loading…",
    error: "Can't reach the ledger right now.",
  },
  zh: {
    title: "公开账本",
    lede: "页面上的每个数字都来自猫楽商城只能追加的事件日志。下载日志，任何一个数字都可以自己重算。",
    profit: "平台利润（累计）",
    profitNote: "售价 = 成本 + 支付手续费 + 基金拨备 + 经营预算，没有利润这一项；数据库会拒绝任何产生平台利润的记账。",
    funds: "资金",
    fund: "基金拨备",
    ops: "经营预算",
    gmv: "累计合格销售额",
    tier: "当前档位",
    maocoin: "Maocoin 与 MAO",
    issued: "已发行到档位池的 MAO",
    tierRow: "第 {n} 档",
    available: "买家可用的奖励",
    frozen: "等待收货解冻的奖励",
    exchanging: "正在兑换",
    exchanged: "已兑换为链上 MAO",
    exchange: "兑换",
    network: "网络",
    devnet: "Solana Devnet（演示，没有真实资产）",
    localnet: "本地演示（没有真实资产）",
    off: "兑换未开放",
    state: "状态",
    running: "运行中",
    paused: "{at} 起暂停：{reason}",
    limits: "上限",
    limitsText: "单笔 {min}–{perTx} · 每人 24 小时 {perDay} · 全平台 24 小时 {platform}",
    mint: "MAO 合约（mint）地址",
    program: "链上程序",
    reserve: "发放金库（由链上程序控制）",
    hot: "兑换签名人",
    recon: "最近一次对账",
    reconOk: "链上与账本一致",
    reconBad: "不一致，兑换已暂停",
    supply: "链上总量",
    reserveBal: "发放金库余额",
    hotBal: "待销毁的转账费",
    burned: "累计销毁（0.5% 转账费）",
    chainTiers: "链上程序已铸档位",
    ledgerOnchain: "账本：已兑换",
    recent: "最近的兑换",
    none: "还没有兑换。",
    st_requested: "发送中",
    st_settled: "已发出",
    st_failed: "已退回",
    tx: "交易",
    price: "二级市场价格",
    priceNote: "价格由第三方交易产生，猫楽商城不定价、不回购。",
    priceNone: "MAO 目前没有二级市场价格。",
    demo: "演示数据",
    source: "来源",
    anchors: "锚定在 Solana 上",
    anchorsLede: "事件日志的根哈希定期以 Memo 写进 Solana。写进去以后，它之前的历史就无法悄悄改写。",
    anchorsNone: "还没有锚定记录。",
    events: "{n} 条事件",
    key: "树头签名公钥 {id}",
    verifyBtn: "在这个浏览器里核对最新一次锚定",
    verifyTooBig: "日志太长，不适合在浏览器里核对，请用公开接口自己写脚本核对。",
    s_download: "已下载 {n} 条事件，并逐条重算叶子哈希",
    s_root: "重算的 Merkle 根与锚定的根一致",
    s_chain: "Solana 上那笔 Memo 里是同一个根",
    s_chainSkip: "本地演示：没有公开的链可以查",
    s_signature: "最新树头由公开的公钥签名",
    s_signatureSkip: "还没有公布签名公钥",
    verify: "自己核对",
    verifyLog: "事件日志长度和签名根哈希",
    verifyEntries: "日志条目",
    verifyRules: "费用与档位规则",
    verifyCode: "源代码（AGPL-3.0）",
    logLine: "共 {n} 条事件 · 根哈希 {root}",
    footer: "猫楽商城以 AGPL-3.0 开源。",
    code: "源代码",
    loading: "加载中…",
    error: "暂时连不上账本。",
  },
} as const;
type Key = keyof (typeof T)["en"];

function useLang(): [Lang, (l: Lang) => void] {
  const initial = (() => {
    try {
      const s = localStorage.getItem("maollar.ledger.lang");
      if (s === "en" || s === "zh") return s;
    } catch {
      /* 存不下就按浏览器语言 */
    }
    return navigator.language.startsWith("zh") ? "zh" : "en";
  })();
  const [lang, set] = useState<Lang>(initial);
  return [
    lang,
    (l) => {
      try {
        localStorage.setItem("maollar.ledger.lang", l);
      } catch {
        /* 忽略 */
      }
      set(l);
    },
  ];
}

async function get<R>(op: string, params = ""): Promise<R> {
  const r = await fetch(`${API}/v1/${op}${params}`);
  if (!r.ok) throw new Error(String(r.status));
  return (await r.json()) as R;
}

function App() {
  const [lang, setLang] = useLang();
  const [sum, setSum] = useState<Summary | null>(null);
  const [rules, setRules] = useState<Rules | null>(null);
  const [ex, setEx] = useState<{ network: string | null; exchanges: Ex[] } | null>(null);
  const [anchors, setAnchors] = useState<Anchors | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  }, [lang]);
  useEffect(() => {
    const load = () =>
      Promise.all([get<Summary>("transparency.summary"), get<Rules>("rules.get", "?tiers=6"), get<{ network: string | null; exchanges: Ex[] }>("exchange.public", "?limit=20"), get<Anchors>("log.anchors", "?limit=10")]).then(
        ([s, r, e, a]) => {
          setAnchors(a);
          setSum(s);
          setRules(r);
          setEx(e);
          setError(false);
        },
        () => setError(true),
      );
    void load();
    const id = setInterval(() => void load(), 30_000);
    return () => clearInterval(id);
  }, []);

  const t = (k: Key, v: Record<string, string | number> = {}) => Object.entries(v).reduce<string>((s, [a, b]) => s.replaceAll(`{${a}}`, String(b)), T[lang][k]);
  const locale = lang === "zh" ? "zh-CN" : "en-US";
  const usd = (s: string) => new Intl.NumberFormat(locale, { style: "currency", currency: "USD" }).format(Number(s));
  const n = (s: string | number, d = 2) => new Intl.NumberFormat(locale, { maximumFractionDigits: d }).format(Number(s));
  const when = (iso: string) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
  const devnet = sum?.exchange.network === "devnet";
  const addr = (a: string | null) =>
    a ? (
      devnet ? (
        <a className="mono" href={`https://explorer.solana.com/address/${a}?cluster=devnet`} target="_blank" rel="noopener noreferrer">
          {a}
        </a>
      ) : (
        <span className="mono">{a}</span>
      )
    ) : (
      "—"
    );

  return (
    <>
      <header className="bar">
        <a className="brand" href="/">
          <img src="/logo-64.png" alt="" width="32" height="32" />
          <span>
            MaoMall <span className="zh">猫楽商城</span>
          </span>
        </a>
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
        <h1>{t("title")}</h1>
        <p className="lede">{t("lede")}</p>
        {error && <p className="warn">{t("error")}</p>}
        {!sum || !rules ? (
          !error && <p className="muted">{t("loading")}</p>
        ) : (
          <>
            <section className="hero" aria-label={t("profit")}>
              <p className="line total">
                <span>{t("profit")}</span>
                <span className="leader" aria-hidden="true" />
                <strong className="num">{usd(sum.usd.platformProfit)}</strong>
              </p>
              <p className="note">{t("profitNote")}</p>
            </section>

            <section>
              <h2>{t("funds")}</h2>
              <Line label={t("fund")} value={usd(sum.usd.fundReserve)} />
              <Line label={t("ops")} value={usd(sum.usd.operatingBudget)} />
              <Line label={t("gmv")} value={usd(rules.eligibleGmvUsd)} />
              <Line label={t("tier")} value={String(rules.currentTier)} />
            </section>

            <section>
              <h2>{t("maocoin")}</h2>
              <Line label={t("issued")} value={n(sum.maocoin.issued, 0)} strong />
              {sum.maocoin.tiersIssued.map((x) => (
                <Line key={x.tier} label={t("tierRow", { n: x.tier })} value={n(x.amount, 0)} sub />
              ))}
              <Line label={t("available")} value={n(sum.maocoin.rewardedAvailable)} />
              <Line label={t("frozen")} value={n(sum.maocoin.rewardedFrozen)} />
              <Line label={t("exchanging")} value={n(sum.maocoin.exchanging)} />
              <Line label={t("exchanged")} value={n(sum.maocoin.exchangedOnchain)} />
            </section>

            <section>
              <h2>{t("exchange")}</h2>
              <dl className="facts">
                <dt>{t("network")}</dt>
                <dd>{sum.exchange.network === "devnet" ? t("devnet") : sum.exchange.network === "localnet" ? t("localnet") : t("off")}</dd>
                <dt>{t("state")}</dt>
                <dd className={sum.exchange.paused ? "bad" : "good"}>
                  {sum.exchange.paused ? t("paused", { at: sum.exchange.pausedAt ? when(sum.exchange.pausedAt) : "", reason: sum.exchange.pausedReason ?? "" }) : t("running")}
                </dd>
                <dt>{t("limits")}</dt>
                <dd>
                  {t("limitsText", {
                    min: n(sum.exchange.limits.minimum, 0),
                    perTx: n(sum.exchange.limits.perTx, 0),
                    perDay: n(sum.exchange.limits.perUserDay, 0),
                    platform: n(sum.exchange.limits.platformDay, 0),
                  })}
                </dd>
                <dt>{t("mint")}</dt>
                <dd>{addr(sum.exchange.mint)}</dd>
                <dt>{t("program")}</dt>
                <dd>{addr(sum.exchange.programId)}</dd>
                <dt>{t("reserve")}</dt>
                <dd>{addr(sum.exchange.reserveAddress)}</dd>
                <dt>{t("hot")}</dt>
                <dd>{addr(sum.exchange.hotAddress)}</dd>
              </dl>
              {sum.exchange.reconciliation && (
                <div className={`recon ${sum.exchange.reconciliation.ok ? "good" : "bad"}`}>
                  <p>
                    <strong>{t("recon")}</strong> · {when(sum.exchange.reconciliation.at)} · {sum.exchange.reconciliation.ok ? t("reconOk") : t("reconBad")}
                  </p>
                  {sum.exchange.reconciliation.detail.problems?.map((p) => (
                    <p key={p} className="mono small">
                      {p}
                    </p>
                  ))}
                  <Line label={t("supply")} value={n(sum.exchange.reconciliation.mintSupply)} />
                  <Line label={t("reserveBal")} value={n(sum.exchange.reconciliation.reserveBalance)} />
                  <Line label={t("hotBal")} value={n(sum.exchange.reconciliation.hotBalance)} />
                  {sum.exchange.reconciliation.detail.program && (
                    <>
                      <Line label={t("burned")} value={n(sum.exchange.reconciliation.detail.program.totalBurned)} />
                      <Line label={t("chainTiers")} value={String(sum.exchange.reconciliation.detail.program.tiersMinted)} />
                    </>
                  )}
                  <Line label={t("ledgerOnchain")} value={n(sum.exchange.reconciliation.ledgerOnchain)} />
                </div>
              )}

              <h3>{t("recent")}</h3>
              {!ex || ex.exchanges.length === 0 ? (
                <p className="muted">{t("none")}</p>
              ) : (
                <table className="ex">
                  <tbody>
                    {ex.exchanges.map((x) => (
                      <tr key={x.exchangeId}>
                        <td className="num">{n(x.amount)}</td>
                        <td>
                          <span className={`st ${x.status}`}>{t(`st_${x.status}` as Key)}</span>
                        </td>
                        <td className="muted small">{when(x.requestedAt)}</td>
                        <td className="mono small">{x.address}</td>
                        <td className="small">
                          {x.txSignature &&
                            (devnet ? (
                              <a href={`https://explorer.solana.com/tx/${x.txSignature}?cluster=devnet`} target="_blank" rel="noopener noreferrer">
                                {t("tx")}
                              </a>
                            ) : (
                              <span className="mono">{`${x.txSignature.slice(0, 6)}…`}</span>
                            ))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>

            {sum.priceShown && (
              <section>
                <h2>{t("price")}</h2>
                {sum.price ? (
                  <>
                    <Line label={`MAO / USD${sum.price.demo ? ` · ${t("demo")}` : ""}`} value={`$${sum.price.priceUsd}`} />
                    <p className="small muted">
                      {t("source")}: {sum.price.url ? <a href={sum.price.url}>{sum.price.source}</a> : sum.price.source} · {when(sum.price.at)}
                    </p>
                  </>
                ) : (
                  <p className="muted">{t("priceNone")}</p>
                )}
                <p className="small">{t("priceNote")}</p>
              </section>
            )}

            {anchors && <AnchorSection anchors={anchors} t={t} when={when} />}

            <section>
              <h2>{t("verify")}</h2>
              <p className="small mono">{t("logLine", { n: sum.log.size, root: sum.log.rootHash ? `${sum.log.rootHash.slice(0, 16)}…` : "—" })}</p>
              <ul className="links">
                <li>
                  <a href={`${API}/v1/log.head`}>{t("verifyLog")}</a>
                </li>
                <li>
                  <a href={`${API}/v1/log.entries?from=0&limit=100`}>{t("verifyEntries")}</a>
                </li>
                <li>
                  <a href={`${API}/v1/rules.get`}>{t("verifyRules")}</a>
                </li>
                <li>
                  <a href={SOURCE}>{t("verifyCode")}</a>
                </li>
              </ul>
            </section>
          </>
        )}
      </main>
      <footer>
        {t("footer")} <a href={SOURCE}>{t("code")}</a>
      </footer>
    </>
  );
}

function AnchorSection({ anchors, t, when }: { anchors: Anchors; t: (k: Key, v?: Record<string, string | number>) => string; when: (iso: string) => string }) {
  const [steps, setSteps] = useState<Step[] | null>(null);
  const latest = anchors.anchors[0];
  async function run() {
    if (!latest) return;
    setSteps([]);
    await verifyAnchor(API, latest, anchors, (s) => setSteps((prev) => [...(prev ?? []), s])).catch((e) =>
      setSteps((prev) => [...(prev ?? []), { key: "download", ok: false, detail: String(e) }]),
    );
  }
  const label = (s: Step) =>
    s.key === "download"
      ? t("s_download", { n: s.detail })
      : s.key === "root"
        ? t("s_root")
        : s.key === "chain"
          ? s.ok === null
            ? t("s_chainSkip")
            : t("s_chain")
          : s.ok === null
            ? t("s_signatureSkip")
            : t("s_signature");
  return (
    <section>
      <h2>{t("anchors")}</h2>
      <p className="small muted">{t("anchorsLede")}</p>
      {anchors.anchors.length === 0 ? (
        <p className="muted">{t("anchorsNone")}</p>
      ) : (
        <table className="ex">
          <tbody>
            {anchors.anchors.map((a) => (
              <tr key={`${a.network}:${a.treeSize}`}>
                <td className="num">{t("events", { n: a.treeSize })}</td>
                <td className="mono small">{`${a.rootHash.slice(0, 16)}…`}</td>
                <td className="muted small">{when(a.anchoredAt)}</td>
                <td className="small">
                  {a.network === "devnet" ? (
                    <a href={`https://explorer.solana.com/tx/${a.txSignature}?cluster=devnet`} target="_blank" rel="noopener noreferrer">
                      {t("tx")}
                    </a>
                  ) : (
                    <span className="mono">{`${a.txSignature.slice(0, 6)}…`}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {anchors.keyId && anchors.publicKey && (
        <p className="small">
          {t("key", { id: anchors.keyId })}: <span className="mono">{anchors.publicKey}</span>
        </p>
      )}
      {latest &&
        (latest.treeSize > MAX_BROWSER_EVENTS ? (
          <p className="small muted">{t("verifyTooBig")}</p>
        ) : (
          <div className="verify">
            <button type="button" onClick={() => void run()} disabled={steps !== null && steps.length < 4}>
              {t("verifyBtn")}
            </button>
            {steps && (
              <ul className="checks">
                {steps.map((s) => (
                  <li key={s.key} className={s.ok === null ? "skip" : s.ok ? "pass" : "fail"}>
                    <span aria-hidden="true">{s.ok === null ? "–" : s.ok ? "✓" : "✗"}</span> {label(s)}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
    </section>
  );
}

function Line({ label, value, strong, sub }: { label: string; value: string; strong?: boolean; sub?: boolean }) {
  return (
    <p className={`line${strong ? " strong" : ""}${sub ? " sub" : ""}`}>
      <span>{label}</span>
      <span className="leader" aria-hidden="true" />
      <span className="num">{value}</span>
    </p>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
