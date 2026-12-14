/**
 * 内核只依赖这两个最小接口，PGlite（测试）、postgres.js / Hyperdrive（生产）都能适配。
 */
export interface Sql {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface Db extends Sql {
  transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T>;
}

/**
 * 数组参数（如 `= ANY($1)`）写成 Postgres 的数组文本。
 * PGlite 会自己转换；postgres.js 在 fetch_types: false 时不认识数组类型，会把数组拼成 "a,b" 导致报错。
 */
function pgParam(v: unknown): unknown {
  if (!Array.isArray(v)) return v;
  const item = (x: unknown) => (x === null || x === undefined ? "NULL" : `"${String(x).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
  return `{${v.map(item).join(",")}}`;
}

/** postgres.js 适配器（结构类型，不引入依赖）。 */
export function fromPostgresJs(sql: {
  unsafe(text: string, params?: unknown[]): Promise<unknown>;
  begin<T>(fn: (tx: { unsafe(text: string, params?: unknown[]): Promise<unknown> }) => Promise<T>): Promise<T>;
}): Db {
  const wrap = (s: { unsafe(text: string, params?: unknown[]): Promise<unknown> }): Sql => ({
    async query<T>(text: string, params: unknown[] = []) {
      return { rows: [...((await s.unsafe(text, params.map(pgParam))) as T[])] };
    },
  });
  return {
    ...wrap(sql),
    transaction: (fn) => sql.begin((tx) => fn(wrap(tx))),
  };
}

/**
 * postgres.js 的连接选项，生产（Hyperdrive）、签名服务和脚本都必须用这一份。
 *
 * 内核写 json / jsonb 参数时传的是已经 JSON.stringify 过的字符串（和 PGlite 的约定一致）。
 * postgres.js 默认会对 json / jsonb 参数再 JSON.stringify 一次，存进去的就成了"JSON 字符串"，
 * 读回来再展开会把字符串拆成逐字符的对象（2026-12-14 用真实 Postgres 模拟预览环境时发现）。
 * 这里改成：字符串原样传，其他值才序列化。读取照常解析成对象。
 */
export const POSTGRES_JS_OPTIONS: {
  fetch_types: false;
  types: { json: { to: number; from: number[]; serialize: (x: unknown) => string; parse: (x: string) => unknown } };
} = {
  fetch_types: false,
  types: {
    json: {
      to: 114,
      from: [114, 3802],
      serialize: (x: unknown) => (typeof x === "string" ? x : JSON.stringify(x)),
      parse: (x: string) => JSON.parse(x) as unknown,
    },
  },
};
