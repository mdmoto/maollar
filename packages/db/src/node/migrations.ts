import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 按顺序返回全部迁移语句：先 drizzle 生成的 migrations/*.sql，再 sql/*.sql（触发器等）。
 * 只在 Node 中使用（测试、本地迁移脚本），不会打包进 Workers。
 */
export function loadMigrationStatements(): string[] {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const statements: string[] = [];
  for (const dir of ["migrations", "sql"]) {
    const files = readdirSync(join(root, dir))
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const file of files) {
      const text = readFileSync(join(root, dir, file), "utf8");
      if (dir === "migrations") {
        statements.push(...text.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean));
      } else {
        statements.push(text);
      }
    }
  }
  return statements;
}
