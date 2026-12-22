import { index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * 没有搜到结果的搜索词（运行状态，不是账本）：用来补同义词和选品。
 * 只记规范化后的词和语言，不记是谁搜的、不记 IP。
 */
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

export const searchMisses = pgTable(
  "search_misses",
  {
    phrase: text("phrase").primaryKey(),
    lang: text("lang").notNull(),
    count: integer("count").notNull().default(1),
    firstAt: ts("first_at").notNull().defaultNow(),
    lastAt: ts("last_at").notNull().defaultNow(),
  },
  (t) => [index("search_misses_count").on(t.count)],
);
