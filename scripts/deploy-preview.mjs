/**
 * 部署预览环境到 Cloudflare（Workers 默认域名 *.workers.dev，不占用 maollar.com）。
 * 由 .github/workflows/deploy-preview.yml 调用；也可以在本机终端运行（需要同样的环境变量）。
 *
 * 需要的环境变量（都放在 GitHub 仓库的 Secrets 里，不进仓库、不打印）：
 *   CLOUDFLARE_API_TOKEN、CLOUDFLARE_ACCOUNT_ID
 *   PREVIEW_DATABASE_URL   Neon dev 分支的直连地址（不带 -pooler）
 *   PREVIEW_AUTH_PEPPER    预览环境专用的随机字符串
 *   PREVIEW_ADMINS         后台管理员，格式 "adam=邮箱"
 * 可选：
 *   FOURPX_APP_KEY、FOURPX_APP_SECRET  4PX 开放平台的密钥，设置后平台物流用实时报价
 *   STRIPE_SECRET_KEY、STRIPE_WEBHOOK_SECRET  Stripe 测试模式的密钥（sk_test_…）和 Webhook 签名密钥（whsec_…）；设置后买家端可以付款
 *   OER_APP_ID             Open Exchange Rates 的 app id，买家端展示用汇率；不设置时用免费的 ExchangeRate-API
 *   GOOGLE_CLIENT_ID       Google 登录的 OAuth 客户端 ID（公开值，工作流里写了默认值）；不设置时买家端不显示 Google 按钮
 *   PREVIEW_WEB_DOMAINS    买家端额外绑定的自有域名，逗号分隔（如 "shop.maollar.com,m.maollar.com"，
 *                          域名须在同一个 Cloudflare 账号里）。第一个是主地址。也可以在 Cloudflare 控制台手动绑，
 *                          但这里要写上同样的域名：部署会把买家端的自有域名设成这里列的这些
 *
 * 步骤：查 workers.dev 子域名 → 建 R2 桶和 Hyperdrive（已有就跳过）→ 数据库迁移 → 部署接口并设置密钥
 *      → 用接口地址构建五个前端并部署 → 目录为空时写入示例商品 → 输出各站地址。
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const env = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`缺少环境变量 ${k}`);
  return v;
};
const TOKEN = env("CLOUDFLARE_API_TOKEN");
const ACCOUNT = env("CLOUDFLARE_ACCOUNT_ID");
const DATABASE_URL = env("PREVIEW_DATABASE_URL");
const PEPPER = env("PREVIEW_AUTH_PEPPER");
const SEED_ADMIN = "seed=admin@maollar.dev"; // 写示例数据用的管理员（dev-seed.ts 固定使用这个邮箱）
const ADMINS = [env("PREVIEW_ADMINS"), SEED_ADMIN].join(",");

const COMPAT = "2026-11-01";
const BUCKET = "maollar-files-preview";
const HYPERDRIVE = "maollar-db-preview";
const NAMES = {
  api: "maollar-api-preview",
  web: "maollar-web-preview",
  supplier: "maollar-supplier-preview",
  admin: "maollar-admin-preview",
  transparency: "maollar-ledger-preview",
  home: "maollar-home-preview",
};

async function cf(path, init = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok && body.success !== false, status: res.status, body };
}
const why = (r) => (r.body.errors ?? []).map((e) => `${e.code} ${e.message}`).join("; ") || `HTTP ${r.status}`;

function run(cmd, args, opts = {}) {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { stdio: "inherit", cwd: root, ...opts, env: { ...process.env, ...(opts.env ?? {}) } });
}
const wrangler = (args, opts) => run("pnpm", ["--filter", "@maollar/api", "exec", "wrangler", ...args], opts);

// 1. workers.dev 子域名
const sub = await cf("/workers/subdomain");
if (!sub.ok || !sub.body.result?.subdomain) {
  throw new Error(`这个 Cloudflare 账号还没有 workers.dev 子域名：在控制台打开一次 Workers & Pages 即可领取（${why(sub)}）`);
}
const url = (name) => `https://${name}.${sub.body.result.subdomain}.workers.dev`;
const URLS = Object.fromEntries(Object.entries(NAMES).map(([k, n]) => [k, url(n)]));

// 买家端的对外地址：绑了自有域名就用第一个（授权页、官网"去商城"链接指向它），workers.dev 地址继续可用
const WEB_DOMAINS = (process.env.PREVIEW_WEB_DOMAINS ?? "")
  .split(",")
  .map((d) => d.trim().toLowerCase())
  .filter(Boolean);
const WEB_URL = WEB_DOMAINS.length ? `https://${WEB_DOMAINS[0]}` : URLS.web;
// 手机端地址：iOS 描述文件里的图标打开它；有 m. 开头的自有域名就用它
const MOBILE_URL = `https://${WEB_DOMAINS.find((d) => d.startsWith("m.")) ?? new URL(WEB_URL).host}`;
// 通行密钥绑定的域：几个自有域名同属一个上级域名（如 maollar.com）时用上级域名，这样各个子域名都能用同一把通行密钥
function passkeyDomain() {
  if (!WEB_DOMAINS.length) return new URL(URLS.web).hostname;
  const parent = WEB_DOMAINS[0].split(".").slice(-2).join(".");
  return WEB_DOMAINS.every((d) => d === parent || d.endsWith(`.${parent}`)) ? parent : WEB_DOMAINS[0];
}
// 后台的自有域名（如 admin.maollar.com）：通行密钥只能在它绑定的域名下使用，后台要强制通行密钥（docs/07 B48）就必须在这个域名下
const ADMIN_DOMAIN = (process.env.PREVIEW_ADMIN_DOMAIN ?? "").trim().toLowerCase();
const RP_ID = passkeyDomain();
const ADMIN_PASSKEY =
  Boolean(ADMIN_DOMAIN) && (ADMIN_DOMAIN === RP_ID || ADMIN_DOMAIN.endsWith(`.${RP_ID}`)) && process.env.ADMIN_PASSKEY_REQUIRED !== "false";
const notes = [];

// 2. R2 桶（私有）
if (!(await cf(`/r2/buckets/${BUCKET}`)).ok) {
  const r = await cf("/r2/buckets", { method: "POST", body: JSON.stringify({ name: BUCKET }) });
  if (!r.ok) throw new Error(`建 R2 桶失败（R2 需要先在控制台开通一次）：${why(r)}`);
  console.log(`created R2 bucket ${BUCKET}`);
}

// 3. Hyperdrive（连 Neon dev 分支）
const list = await cf("/hyperdrive/configs");
if (!list.ok) throw new Error(`读取 Hyperdrive 失败：${why(list)}`);
const existing = (list.body.result ?? []).find((c) => c.name === HYPERDRIVE);
let hyperdriveId = existing?.id;
// 关掉 Hyperdrive 的查询缓存：默认会把只读查询缓存约 60 秒，账本、订单状态、可付金额会读到旧值（2026-12-25 结算测试时遇到）
if (existing && existing.caching?.disabled !== true) {
  const r = await cf(`/hyperdrive/configs/${existing.id}`, { method: "PATCH", body: JSON.stringify({ caching: { disabled: true } }) });
  // 关不掉也不中断部署，只提醒（结算的可付金额已改为在写入事务里核对，不依赖这里）
  if (!r.ok) console.warn(`::warning::关闭 Hyperdrive 缓存失败：${why(r)}`);
  else console.log(`disabled query caching on Hyperdrive ${HYPERDRIVE}`);
}
if (!hyperdriveId) {
  const u = new URL(DATABASE_URL);
  const origin = {
    scheme: "postgres",
    host: u.hostname,
    port: Number(u.port || 5432),
    database: decodeURIComponent(u.pathname.slice(1)),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
  };
  const r = await cf("/hyperdrive/configs", { method: "POST", body: JSON.stringify({ name: HYPERDRIVE, origin, caching: { disabled: true } }) });
  if (!r.ok) throw new Error(`建 Hyperdrive 失败：${why(r)}`);
  hyperdriveId = r.body.result.id;
  console.log(`created Hyperdrive ${HYPERDRIVE}`);
}

// 4. 数据库迁移（只执行还没执行过的）
run("pnpm", ["--filter", "@maollar/db", "migrate"], { env: { DATABASE_URL } });

// 5. 接口
const dbUrl = new URL(DATABASE_URL);
const DB_HOST = `${dbUrl.hostname}:${dbUrl.port || 5432}`;
const apiConfig = {
  name: NAMES.api,
  main: "src/index.ts",
  compatibility_date: COMPAT,
  compatibility_flags: ["nodejs_compat"],
  workers_dev: true,
  observability: { enabled: true },
  // 每个请求要和数据库往返很多次；数据库在新加坡（Neon）。指定把接口放到离数据库主机最近的机房运行，
  // 否则每次往返都要跨洋（2026-12-18 写示例数据时每分钟只有 3～4 件；当时用的 smart 模式没有生效）
  placement: { mode: "targeted", host: DB_HOST },
  vars: {
    APP_VERSION: "1.0.0-preview",
    ENVIRONMENT: "preview",
    RP_ID,
    ORIGINS: [...new Set([...WEB_DOMAINS.map((d) => `https://${d}`), ...(ADMIN_DOMAIN ? [`https://${ADMIN_DOMAIN}`] : []), URLS.web, URLS.supplier, URLS.admin, URLS.transparency, URLS.home])].join(","),
    // 管理员必须用通行密钥登录：只有后台绑上了通行密钥域名下的网址才打开；绑定失败时下面会改回 false 重新部署接口，避免把管理员锁在外面
    ADMIN_PASSKEY_REQUIRED: ADMIN_PASSKEY ? "true" : "false",
    CONSENT_URL: `${WEB_URL}/authorize`,
    MEDIA_BASE_URL: `${URLS.api}/media`,
    MAIL_FROM: "no-reply@maollar.com",
    AIRWALLEX_ENV: "sandbox",
    // 预览没有 Airwallex：用固定的演示汇率算售价（只在 ENVIRONMENT = preview 时生效）
    FX_FIXED_CNY_USD: "0.1381",
    // Stripe 付款完成或取消后回到买家端的订单页
    CHECKOUT_SUCCESS_URL: `${WEB_URL}/orders/{orderId}?paid=1`,
    CHECKOUT_CANCEL_URL: `${WEB_URL}/orders/{orderId}`,
    // Google 登录：接口只接受这个客户端签发的 ID Token（A16）
    ...(process.env.GOOGLE_CLIENT_ID ? { GOOGLE_CLIENT_IDS: process.env.GOOGLE_CLIENT_ID } : {}),
  },
  hyperdrive: [{ binding: "DB", id: hyperdriveId }],
  r2_buckets: [{ binding: "FILES", bucket_name: BUCKET }],
  // 发验证码：maollar.com 已开通 Cloudflare 邮件路由。Workers 免费版只能发给邮件路由里已验证的收件地址
  //（目前是负责人的邮箱）；给任意邮箱发需要 Workers 付费版（docs/07 A1）
  send_email: [{ name: "EMAIL" }],
  // 限流（数值与 apps/api/src/ratelimit.ts 的 LIMITS 一致；namespace_id 是本账号内自定的编号）
  ratelimits: [
    { name: "RL_AUTH", namespace_id: "1101", simple: { limit: 10, period: 60 } },
    { name: "RL_SEARCH", namespace_id: "1102", simple: { limit: 120, period: 60 } },
    { name: "RL_ANON", namespace_id: "1103", simple: { limit: 600, period: 60 } },
    { name: "RL_USER", namespace_id: "1104", simple: { limit: 1200, period: 60 } },
  ],
};
const apiConfigPath = join(root, "apps/api/wrangler.preview.json");
// 账号暂不支持按主机指定位置或限流绑定时，逐步退回（自动选择位置 → 不限流），部署不中断，并在摘要里提示
const fallbacks = [
  () => {
    apiConfig.placement = { mode: "smart" };
    return "targeted placement was not accepted; using smart placement";
  },
  () => {
    delete apiConfig.ratelimits;
    return "rate-limit bindings were not accepted; deployed without rate limiting";
  },
];
for (let i = 0; ; i++) {
  writeFileSync(apiConfigPath, JSON.stringify(apiConfig, null, 2));
  try {
    wrangler(["deploy", "-c", apiConfigPath]);
    break;
  } catch (err) {
    if (i >= fallbacks.length) throw err;
    const note = fallbacks[i]();
    console.log(note);
    notes.push(`⚠️ ${note}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), "maollar-"));
const secretsFile = join(dir, "secrets.json");
try {
  // 4PX 实时运费（可选）：没设置时预览环境用参考运价估算
  const optional = Object.fromEntries(["FOURPX_APP_KEY", "FOURPX_APP_SECRET", "OER_APP_ID", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])));
  writeFileSync(secretsFile, JSON.stringify({ AUTH_PEPPER: PEPPER, ADMINS, ...optional }), { mode: 0o600 });
  wrangler(["secret", "bulk", secretsFile, "-c", apiConfigPath]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// 6. 前端：构建时写入接口地址，部署为只含静态文件的 Worker（单页应用回退到 index.html）
const FRONTENDS = [
  ["web", "@maollar/web", { VITE_MOBILE_URL: MOBILE_URL, ...(process.env.GOOGLE_CLIENT_ID ? { VITE_GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID } : {}) }],
  ["supplier", "@maollar/supplier", {}],
  ["admin", "@maollar/admin", {}],
  ["transparency", "@maollar/transparency", {}],
  ["home", "@maollar/home", { VITE_SHOP_URL: WEB_URL, VITE_LEDGER_URL: URLS.transparency, VITE_DOWNLOAD_URL: `${MOBILE_URL}/app` }],
];
for (const [app, pkg, extra] of FRONTENDS) {
  run("pnpm", ["--filter", pkg, "build"], { env: { VITE_API_BASE: URLS.api, ...extra } });
  const configPath = join(root, `apps/${app}/wrangler.preview.json`);
  const config = {
    name: NAMES[app],
    compatibility_date: COMPAT,
    workers_dev: true,
    assets: { directory: "./dist", not_found_handling: "single-page-application" },
  };
  const domains = app === "web" ? WEB_DOMAINS : app === "admin" && ADMIN_DOMAIN ? [ADMIN_DOMAIN] : [];
  if (domains.length) config.routes = domains.map((pattern) => ({ pattern, custom_domain: true }));
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  try {
    wrangler(["deploy", "-c", configPath]);
  } catch (err) {
    if (!domains.length) throw err;
    // 一起绑失败：逐个试，绑得上的留下，一个域名出问题不连累其他域名（例如新加的 maollar.com 还被旧官网占着时，shop.maollar.com 照常可用）
    const bound = [];
    for (const d of domains) {
      config.routes = [...bound, d].map((pattern) => ({ pattern, custom_domain: true }));
      writeFileSync(configPath, JSON.stringify(config, null, 2));
      try {
        wrangler(["deploy", "-c", configPath]);
        bound.push(d);
      } catch {
        console.warn(`::warning::${d} 没能绑定到 ${NAMES[app]}`);
      }
    }
    if (bound.length < domains.length) {
      config.routes = bound.map((pattern) => ({ pattern, custom_domain: true }));
      if (!bound.length) delete config.routes;
      writeFileSync(configPath, JSON.stringify(config, null, 2));
      wrangler(["deploy", "-c", configPath]);
    }
    const failed = domains.filter((d) => !bound.includes(d));
    if (app === "admin" && failed.length && apiConfig.vars.ADMIN_PASSKEY_REQUIRED === "true") {
      // 后台没绑上自有域名，通行密钥用不了：关掉强制并重新部署接口（密钥在接口上保留，不用重设）
      apiConfig.vars.ADMIN_PASSKEY_REQUIRED = "false";
      writeFileSync(apiConfigPath, JSON.stringify(apiConfig, null, 2));
      wrangler(["deploy", "-c", apiConfigPath]);
      notes.push(`⚠️ 后台没能绑定 ${ADMIN_DOMAIN}，管理员暂不强制通行密钥（docs/07 B48）。`);
    }
    if (app === "web" && failed.includes(domains[0])) {
      // 主域名没绑上：付款后的跳转、AI 授权页改用第一个绑上的域名，免得跳到别的网站
      const fallback = bound[0] ? `https://${bound[0]}` : URLS.web;
      apiConfig.vars.CHECKOUT_SUCCESS_URL = `${fallback}/orders/{orderId}?paid=1`;
      apiConfig.vars.CHECKOUT_CANCEL_URL = `${fallback}/orders/{orderId}`;
      apiConfig.vars.CONSENT_URL = `${fallback}/authorize`;
      writeFileSync(apiConfigPath, JSON.stringify(apiConfig, null, 2));
      wrangler(["deploy", "-c", apiConfigPath]);
      notes.push(`⚠️ 主域名 ${domains[0]} 没绑上，付款跳转和 AI 授权页暂用 ${fallback}。`);
    }
    if (failed.length) {
      notes.push(
        `⚠️ ${failed.join("、")} 没能由部署脚本绑定（见上面 wrangler 的报错）。` +
          `常见原因：域名还挂在别的 Pages 项目或 Worker 上，或已有 DNS 记录（先在 Cloudflare 里移除）；或 API 令牌缺少该域名的 Workers Routes 和 DNS 编辑权限。`,
      );
    }
  }
}

// 7. 基础示例商品（目录为空时才写入，十几件，几分钟）。批量补到 500 件很慢，
//    由单独的工作流 .github/workflows/seed-preview.yml 手动运行，不拖慢每次部署
run("pnpm", ["--filter", "@maollar/api", "exec", "tsx", "scripts/seed-preview.ts"], {
  env: { API_URL: URLS.api, DATABASE_URL, AUTH_PEPPER: PEPPER, ADMINS, SEED_TARGET: "1" },
});

// 8. 地址
const lines = [
  "## 预览环境地址",
  "",
  `- 官网：${URLS.home}`,
  `- 安装页（iOS 描述文件、安卓安装）：${MOBILE_URL}/app`,
  `- 商城（买家端）：${WEB_DOMAINS.length ? `${WEB_DOMAINS.map((d) => `https://${d}`).join("、")}（也可用 ${URLS.web}）` : URLS.web}`,
  `- 商家端：${URLS.supplier}`,
  `- 平台后台：${ADMIN_DOMAIN ? `https://${ADMIN_DOMAIN}（` : ""}${URLS.admin}${ADMIN_DOMAIN ? "）" : ""}${apiConfig.vars.ADMIN_PASSKEY_REQUIRED === "true" ? " · 管理员需通行密钥" : ""}`,
  `- 公开账本：${URLS.transparency}`,
  `- 接口：${URLS.api}/health`,
  "",
  ...notes,
];
console.log(lines.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
