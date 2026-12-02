import { numeric, text, timestamp } from "drizzle-orm/pg-core";

/** USD 账本金额：20 位，8 位小数，读出为字符串，交给 @maollar/shared 的 parseAmount 处理。 */
export const usd = (name: string) => numeric(name, { precision: 20, scale: 8 });

/** 原币种金额：按币种最小单位之上留足精度。 */
export const money = (name: string) => numeric(name, { precision: 20, scale: 4 });

/** ISO 4217 三位币种代码。 */
export const currency = (name: string) => text(name);

export const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

/** 只追加表的哈希链字段：本条哈希 = sha256(上一条哈希 + 本条规范化内容)。 */
export const chain = {
  prevHash: () => text("prev_hash").notNull(),
  hash: () => text("hash").notNull().unique(),
};
