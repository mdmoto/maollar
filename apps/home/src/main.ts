/**
 * maollar.com 官网的页面脚本（从 mdmoto/home 移植，2026-12-09）。
 * 原页面的内联脚本都搬到这里：CSP 只允许本站的脚本文件，不允许内联脚本和 onclick。
 * 字体改用本地字体包，不再从外部字体镜像加载。
 */
import "@fontsource/syne/400.css";
import "@fontsource/syne/600.css";
import "@fontsource/syne/700.css";
import "@fontsource/syne/800.css";
import "@fontsource/dm-mono/300.css";
import "@fontsource/dm-mono/400.css";
import "@fontsource/dm-mono/500.css";
import "@fontsource/instrument-serif/400.css";
import "@fontsource/instrument-serif/400-italic.css";
import "./styles.css";

type Strings = Record<string, string>;

const SUPPORTED = ["en", "zh", "ja", "ko", "es", "fr", "de", "th", "ar"] as const;
type Lang = (typeof SUPPORTED)[number];
const isLang = (v: string | null | undefined): v is Lang => !!v && (SUPPORTED as readonly string[]).includes(v);

/** 对外链接：构建时用环境变量换成 1.0 的地址，未设置时沿用现有地址 */
const LINKS = {
  shop: import.meta.env.VITE_SHOP_URL ?? "https://shop.maollar.com",
  ledger: import.meta.env.VITE_LEDGER_URL ?? "https://fund.maollar.com",
  download: import.meta.env.VITE_DOWNLOAD_URL ?? "https://download.maollar.com",
} as const;

// ---------- 滚动出现 ----------
const reveal = new IntersectionObserver(
  (entries) => {
    entries.forEach((e, i) => {
      if (e.isIntersecting) {
        window.setTimeout(() => e.target.classList.add("v"), i * 50);
        reveal.unobserve(e.target);
      }
    });
  },
  { threshold: 0.07 },
);
document.querySelectorAll(".r").forEach((el) => reveal.observe(el));

// ---------- 导航栏滚动后的描边 ----------
const nav = document.getElementById("nav");
window.addEventListener(
  "scroll",
  () => {
    if (nav) nav.style.borderBottomColor = window.scrollY > 60 ? "rgba(201,168,76,0.2)" : "rgba(255,255,255,0.07)";
  },
  { passive: true },
);

// ---------- 多语言 ----------
const cache = new Map<Lang, Strings>();

async function load(lang: Lang): Promise<Strings | null> {
  const hit = cache.get(lang);
  if (hit) return hit;
  try {
    const res = await fetch(`/locales/${lang}.json`);
    if (!res.ok) throw new Error(`locale ${lang}: ${res.status}`);
    const data = (await res.json()) as Strings;
    cache.set(lang, data);
    return data;
  } catch (err) {
    console.error(err);
    return lang === "en" ? null : load("en");
  }
}

function applyLinks(lang: Lang) {
  document.querySelectorAll<HTMLAnchorElement>("a[data-link]").forEach((a) => {
    const key = a.dataset.link as keyof typeof LINKS | undefined;
    if (!key || !(key in LINKS)) return;
    const url = new URL(LINKS[key]);
    if (key === "shop") url.searchParams.set("lang", lang);
    a.href = url.toString();
  });
}

function remember(lang: Lang) {
  try {
    localStorage.setItem("maollar-lang", lang);
  } catch {
    /* 隐私模式下可能不可用 */
  }
}

async function setLanguage(lang: Lang) {
  remember(lang);
  const strings = await load(lang);
  if (!strings) return;
  document.documentElement.setAttribute("dir", lang === "ar" ? "rtl" : "ltr");
  document.documentElement.setAttribute("lang", lang);
  // 文案来自本站的语言文件，其中有 <br>、<span> 等排版标签
  document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    const value = key ? strings[key] : undefined;
    if (value) el.innerHTML = value;
  });
  // 图表横轴两端的"创世阶段 / 未来阶段"
  const genesis = document.querySelector("svg text:nth-of-type(1)");
  const future = document.querySelector("svg text:nth-of-type(2)");
  if (genesis && strings.gv_genesis) genesis.textContent = strings.gv_genesis;
  if (future && strings.gv_future) future.textContent = strings.gv_future;
  const select = document.getElementById("lang-select") as HTMLSelectElement | null;
  if (select) select.value = lang;
  applyLinks(lang);
  fitHero();
}

// ---------- 首屏大字：任何语言、任何屏幕都排成两行 ----------
// 每行不换行；放不下时按比例缩小字号，直到最长的一行正好放下
function fitHero() {
  const h1 = document.querySelector<HTMLElement>(".hero h1");
  if (!h1) return;
  h1.style.whiteSpace = "nowrap";
  h1.style.maxWidth = "100%"; // 不让标题本身撑得比页面还宽，这样才量得出放不放得下
  h1.style.fontSize = "";
  for (let i = 0; i < 2; i++) {
    const size = parseFloat(getComputedStyle(h1).fontSize);
    const avail = h1.clientWidth;
    const need = h1.scrollWidth;
    if (!(avail > 0 && need > avail)) break;
    h1.style.fontSize = `${Math.floor(size * (avail / need) * 0.98)}px`;
  }
}
let fitTimer = 0;
window.addEventListener("resize", () => {
  window.clearTimeout(fitTimer);
  fitTimer = window.setTimeout(fitHero, 100);
});
void document.fonts.ready.then(fitHero);

document.getElementById("lang-select")?.addEventListener("change", (e) => {
  const v = (e.target as HTMLSelectElement).value;
  if (isLang(v)) void setLanguage(v);
});
document.querySelectorAll<HTMLAnchorElement>("a[data-lang]").forEach((a) => {
  a.addEventListener("click", (e) => {
    e.preventDefault();
    const v = a.dataset.lang;
    if (isLang(v)) void setLanguage(v);
  });
});

function initialLang(): Lang {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem("maollar-lang");
  } catch {
    /* 忽略 */
  }
  if (isLang(saved)) return saved;
  const browser = navigator.language.split("-")[0];
  return isLang(browser) ? browser : "en";
}
void setLanguage(initialLang());

// ---------- 代币经济图表：悬停或点按看每一档的实际数字 ----------
function initChart() {
  const svg = document.getElementById("tokenomics-svg") as SVGSVGElement | null;
  const tip = svg?.querySelector<SVGGElement>("#tk-tip");
  const box = tip?.querySelector("rect");
  const txt = tip?.querySelector<SVGTextElement>("text");
  const guide = svg?.querySelector("#tk-guide");
  if (!svg || !tip || !box || !txt || !guide) return;
  const NS = "http://www.w3.org/2000/svg";
  const label = (k: string) => svg.querySelector(`[data-i18n="${k}"]`)?.textContent ?? "";
  const usd = (v: number) => {
    for (const [d, s] of [[1e9, "B"], [1e6, "M"], [1e3, "K"]] as const) if (v >= d) return `$${Number((v / d).toFixed(1))}${s}`;
    return `$${Math.round(v)}`;
  };
  const num = (v: string | undefined) => Number(Number(v).toPrecision(3)).toLocaleString("en-US", { maximumFractionDigits: 8 });

  function show(el: SVGRectElement) {
    const d = el.dataset;
    const x = parseFloat(el.getAttribute("x") ?? "0") + parseFloat(el.getAttribute("width") ?? "0") / 2;
    const lines: [string, boolean][] = [
      [label("s5_tt_m").replace("{n}", d.n ?? ""), true],
      [`${label("s5_tt_gmv")}  ${usd(Number(d.g))}`, false],
      [`${label("s5_lg_bar")}  ${num(d.c)}`, false],
      [`${label("s5_lg_fund")}  ${usd(Number(d.f))}`, false],
      [`${label("s5_lg_p")}  $${num(d.p)}`, false],
    ];
    txt!.replaceChildren(
      ...lines.map(([text, head], i) => {
        const t = document.createElementNS(NS, "tspan");
        t.setAttribute("x", "0");
        t.setAttribute("dy", i ? "16" : "0");
        if (head) {
          t.setAttribute("fill", "var(--gold)");
          t.setAttribute("font-weight", "700");
        }
        t.textContent = text;
        return t;
      }),
    );
    const bb = txt!.getBBox();
    const w = bb.width + 20;
    const h = bb.height + 14;
    let tx = x + 12;
    if (tx + w > 795) tx = x - 12 - w;
    const ty = Math.max(40, Math.min(parseFloat(d.y ?? "0") - h / 2, 330 - h));
    box!.setAttribute("width", String(w));
    box!.setAttribute("height", String(h));
    box!.setAttribute("x", "-10");
    box!.setAttribute("y", String(bb.y - 7));
    tip!.setAttribute("transform", `translate(${tx + 10},${ty - bb.y + 7})`);
    tip!.setAttribute("visibility", "visible");
    guide!.setAttribute("x1", String(x));
    guide!.setAttribute("x2", String(x));
    guide!.setAttribute("opacity", "0.6");
  }
  const hide = () => {
    tip.setAttribute("visibility", "hidden");
    guide.setAttribute("opacity", "0");
  };
  svg.querySelectorAll<SVGRectElement>(".tk-hit").forEach((el) => {
    el.addEventListener("mouseenter", () => show(el));
    el.addEventListener("click", () => show(el));
  });
  svg.addEventListener("mouseleave", hide);
}
initChart();
