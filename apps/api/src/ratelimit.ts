/**
 * 按 IP / 账号限流（Cloudflare Workers 的 Rate Limiting 绑定，部署脚本里配置；测试和本地没有绑定时不限流）。
 * 计数在每个 Cloudflare 机房各自累计，是防刷用的粗限流，不是精确配额。
 *
 *   RL_AUTH    登录类（验证码、Google 登录、通行密钥登录）、OAuth 动态注册：每 IP 每分钟 10 次
 *   RL_SEARCH  搜索、联想：每 IP 每分钟 120 次（联想是边输入边查）
 *   RL_ANON    其他未登录请求：每 IP 每分钟 600 次
 *   RL_USER    登录后的请求：每个账号每分钟 1200 次
 * 公开图片 /media/* 和 /health 不限。
 */
export type RateLimiter = { limit(o: { key: string }): Promise<{ success: boolean }> };

export const LIMITS = {
  RL_AUTH: { limit: 10, period: 60 },
  RL_SEARCH: { limit: 120, period: 60 },
  RL_ANON: { limit: 600, period: 60 },
  RL_USER: { limit: 1200, period: 60 },
} as const;
export type LimitName = keyof typeof LIMITS;

const AUTH = /^\/(v1\/(auth\.(requestCode|verifyCode|oauthNonce|oauthLogin|passkeyLoginOptions|passkeyLogin)|security\.sendCode)|oauth\/register)$/;
const SEARCH = /^\/v1\/catalog\.(search|suggest)$/;

/** 这个请求要过哪些限流器；返回 [绑定名, 计数键] */
export function limitsFor(path: string, ip: string | undefined, account: string | null): [LimitName, string][] {
  if (path === "/health" || path.startsWith("/media/")) return [];
  const out: [LimitName, string][] = [];
  if (ip && AUTH.test(path)) out.push(["RL_AUTH", `ip:${ip}`]);
  else if (ip && SEARCH.test(path)) out.push(["RL_SEARCH", `ip:${ip}`]);
  if (account) out.push(["RL_USER", `acct:${account}`]);
  else if (ip) out.push(["RL_ANON", `ip:${ip}`]);
  return out;
}

/** 返回超限的绑定名；都没超返回 null。绑定不存在（测试、本地）时跳过 */
export async function overLimit(env: unknown, checks: [LimitName, string][]): Promise<LimitName | null> {
  for (const [name, key] of checks) {
    const b = (env as Record<string, unknown> | undefined)?.[name] as RateLimiter | undefined;
    if (!b || typeof b.limit !== "function") continue;
    if (!(await b.limit({ key })).success) return name;
  }
  return null;
}
