import { bigint, integer, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

/**
 * 私有存储中的文件（内容寻址：键即 SHA-256）。同一文件可能被多个委托人上传，分别登记归属。
 * 这是运行状态而非账本：事件里只记哈希，文件本身可依法删除。
 */
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

export const files = pgTable("files", {
  sha256: text("sha256").primaryKey(),
  mime: text("mime").notNull(),
  bytes: bigint("bytes", { mode: "number" }).notNull(),
  /** 图片的宽高（像素），上传时从文件头读出；不是图片或读不出时为空。瀑布流据此先排版，不用等图片下载 */
  width: integer("width"),
  height: integer("height"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const fileOwners = pgTable(
  "file_owners",
  {
    sha256: text("sha256").notNull(),
    /** 委托人，例如 supplier:sup_x */
    owner: text("owner").notNull(),
    uploadedBy: text("uploaded_by").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.sha256, t.owner] })],
);
