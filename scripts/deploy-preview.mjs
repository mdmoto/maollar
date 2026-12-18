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
 *   PREVIEW_WEB_DOMAIN     买家端额外绑定的自有域名（如 m.maollar.com，域名须在同一个 Cloudflare 账号里）。
 *                          在 CI 里部署时，这个域名上原有的 DNS 记录会被改为指向买家端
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

// 买家端的对外地址：绑了自有域名就用自有域名（通行密钥、授权页、官网"去商城"链接都指向它），workers.dev 地址继续可用
const WEB_DOMAIN = process.env.PREVIEW_WEB_DOMAIN?.trim() || "";
const WEB_URL = WEB_DOMAIN ? `https://${WEB_DOMAIN}` : URLS.web;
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
let hyperdriveId = (list.body.result ?? []).find((c) => c.name === HYPERDRIVE)?.id;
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
  const r = await cf("/hyperdrive/configs", { method: "POST", body: JSON.stringify({ name: HYPERDRIVE, origin }) });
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
    RP_ID: new URL(WEB_URL).hostname,
    ORIGINS: [...new Set([WEB_URL, URLS.web, URLS.supplier, URLS.admin, URLS.transparency, URLS.home])].join(","),
    CONSENT_URL: `${WEB_URL}/authorize`,
    MEDIA_BASE_URL: `${URLS.api}/media`,
    MAIL_FROM: "no-reply@maollar.com",
    AIRWALLEX_ENV: "sandbox",
    // 预览没有 Airwallex：用固定的演示汇率算售价（只在 ENVIRONMENT = preview 时生效）
    FX_FIXED_CNY_USD: "0.1381",
  },
  hyperdrive: [{ binding: "DB", id: hyperdriveId }],
  r2_buckets: [{ binding: "FILES", bucket_name: BUCKET }],
  // 发验证码：maollar.com 已开通 Cloudflare 邮件路由。Workers 免费版只能发给邮件路由里已验证的收件地址
  //（目前是负责人的邮箱）；给任意邮箱发需要 Workers 付费版（docs/07 A1）
  send_email: [{ name: "EMAIL" }],
};
const apiConfigPath = join(root, "apps/api/wrangler.preview.json");
writeFileSync(apiConfigPath, JSON.stringify(apiConfig, null, 2));
try {
  wrangler(["deploy", "-c", apiConfigPath]);
} catch {
  // 账号暂不支持按主机指定位置时，退回自动选择（smart），部署不中断
  console.log("targeted placement was not accepted; falling back to smart placement");
  apiConfig.placement = { mode: "smart" };
  writeFileSync(apiConfigPath, JSON.stringify(apiConfig, null, 2));
  wrangler(["deploy", "-c", apiConfigPath]);
}

const dir = mkdtempSync(join(tmpdir(), "maollar-"));
const secretsFile = join(dir, "secrets.json");
try {
  writeFileSync(secretsFile, JSON.stringify({ AUTH_PEPPER: PEPPER, ADMINS }), { mode: 0o600 });
  wrangler(["secret", "bulk", secretsFile, "-c", apiConfigPath]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// 6. 前端：构建时写入接口地址，部署为只含静态文件的 Worker（单页应用回退到 index.html）
const FRONTENDS = [
  ["web", "@maollar/web", {}],
  ["supplier", "@maollar/supplier", {}],
  ["admin", "@maollar/admin", {}],
  ["transparency", "@maollar/transparency", {}],
  ["home", "@maollar/home", { VITE_SHOP_URL: WEB_URL, VITE_LEDGER_URL: URLS.transparency }],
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
  const domain = app === "web" ? WEB_DOMAIN : "";
  if (domain) config.routes = [{ pattern: domain, custom_domain: true }];
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  try {
    wrangler(["deploy", "-c", configPath]);
  } catch (err) {
    if (!domain) throw err;
    // 绑域名失败（多半是 API 令牌缺少该域名的 Workers Routes / DNS 编辑权限）：先不绑域名部署，部署不中断
    delete config.routes;
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    wrangler(["deploy", "-c", configPath]);
    notes.push(
      `⚠️ ${domain} 没绑上（见上面 wrangler 的报错）。可以在 Cloudflare 控制台手动绑：Workers & Pages → ${NAMES.web} → Settings → Domains & Routes → Add → Custom domain → ${domain}；` +
        `或给 API 令牌加上 maollar.com 的 Workers Routes 和 DNS 编辑权限后重新部署。`,
    );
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
  `- 商城（买家端）：${WEB_URL}${WEB_DOMAIN ? `（也可用 ${URLS.web}）` : ""}`,
  `- 商家端：${URLS.supplier}`,
  `- 平台后台：${URLS.admin}`,
  `- 公开账本：${URLS.transparency}`,
  `- 接口：${URLS.api}/health`,
  "",
  ...notes,
];
console.log(lines.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
