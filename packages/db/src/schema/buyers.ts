import { bigint, pgTable, primaryKey, text } from "drizzle-orm/pg-core";

/**
 * 第三方登录身份（Google、Apple）→ 账号。视图：由 BuyerRegistered / BuyerIdentityLinked 的私密部分投影，可重建；
 * 依法删除个人数据后随之消失。按提供方的 subject（而不是邮箱）识别，Apple 的隐私转发邮箱也能用。
 */
export const identities = pgTable(
  "identities",
  {
    provider: text("provider").notNull(),
    subject: text("subject").notNull(),
    accountId: text("account_id").notNull(),
    updatedSeq: bigint("updated_seq", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.subject] })],
);
