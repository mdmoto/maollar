/**
 * 内核只依赖这两个最小接口，PGlite（测试）、postgres.js / Hyperdrive（生产）都能适配。
 */
export interface Sql {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface Db extends Sql {
  transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T>;
}

/** postgres.js 适配器（结构类型，不引入依赖）。 */
export function fromPostgresJs(sql: {
  unsafe(text: string, params?: unknown[]): Promise<unknown>;
  begin<T>(fn: (tx: { unsafe(text: string, params?: unknown[]): Promise<unknown> }) => Promise<T>): Promise<T>;
}): Db {
  const wrap = (s: { unsafe(text: string, params?: unknown[]): Promise<unknown> }): Sql => ({
    async query<T>(text: string, params: unknown[] = []) {
      return { rows: [...((await s.unsafe(text, params)) as T[])] };
    },
  });
  return {
    ...wrap(sql),
    transaction: (fn) => sql.begin((tx) => fn(wrap(tx))),
  };
}
