/**
 * 迁移脚本：DATABASE_URL=postgres://... pnpm --filter @maollar/db migrate [--baseline 0000_kernel.sql]
 *
 * - migrations/*.sql 只执行一次，执行记录写入 maollar_migrations 表。
 * - sql/*.sql 是可重复执行的触发器脚本，每次都执行。
 * - --baseline <文件名>：把已经手工执行过的迁移登记为已执行（不重新执行）。
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const baselineIndex = process.argv.indexOf("--baseline");
const baseline = baselineIndex > 0 ? process.argv[baselineIndex + 1] : undefined;

const sql = postgres(url, { max: 1 });
try {
  await sql`CREATE TABLE IF NOT EXISTS maollar_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
  if (baseline) {
    await sql`INSERT INTO maollar_migrations (name) VALUES (${baseline}) ON CONFLICT DO NOTHING`;
    console.log(`baseline recorded: ${baseline}`);
  }
  const applied = new Set((await sql`SELECT name FROM maollar_migrations`).map((r) => r.name as string));

  for (const file of readdirSync(join(root, "migrations")).filter((f) => f.endsWith(".sql")).sort()) {
    if (applied.has(file)) continue;
    const statements = readFileSync(join(root, "migrations", file), "utf8")
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    await sql.begin(async (tx) => {
      for (const statement of statements) await tx.unsafe(statement);
      await tx`INSERT INTO maollar_migrations (name) VALUES (${file})`;
    });
    console.log(`applied ${file}`);
  }

  for (const file of readdirSync(join(root, "sql")).filter((f) => f.endsWith(".sql")).sort()) {
    await sql.unsafe(readFileSync(join(root, "sql", file), "utf8"));
    console.log(`ran ${file}`);
  }
} finally {
  await sql.end();
}
