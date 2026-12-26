import { sql } from "drizzle-orm";
import { bigint, index, integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

/** 视图：商家运费模板、订单。由 packages/domain 投影，可重建 */
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

export const shippingView = pgTable(
  "shipping_view",
  {
    supplierId: text("supplier_id").notNull(),
    /** ISO 3166-1 国家代码：US、TH、SA */
    market: text("market").notNull(),
    rule: jsonb("rule").notNull(),
    updatedSeq: bigint("updated_seq", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.supplierId, t.market] })],
);

export const ordersView = pgTable(
  "orders_view",
  {
    id: text("id").primaryKey(),
    buyerRef: text("buyer_ref").notNull(),
    market: text("market").notNull(),
    status: text("status").notNull(),
    /** 下单时固定的明细、运费、合计（与 OrderPlaced 事件一致） */
    lines: jsonb("lines").notNull(),
    shipping: jsonb("shipping").notNull(),
    totals: jsonb("totals").notNull(),
    payment: jsonb("payment"),
    shipments: jsonb("shipments").notNull().default(sql`'[]'::jsonb`),
    refunds: jsonb("refunds").notNull().default(sql`'[]'::jsonb`),
    placedBy: jsonb("placed_by").notNull(),
    version: integer("version").notNull(),
    updatedSeq: bigint("updated_seq", { mode: "number" }).notNull(),
    placedAt: ts("placed_at").notNull(),
    /** 确认收货的时间（售后期从这里算） */
    deliveredAt: ts("delivered_at"),
    /** 当前（或最近一次）售后申请：编号、状态、原因、金额、照片哈希、商家意见、处理结果；文字说明在 event_private */
    afterSale: jsonb("after_sale"),
  },
  (t) => [index("orders_view_buyer").on(t.buyerRef), index("orders_view_status").on(t.status)],
);

/** 每个订单涉及的商家，便于商家查看自己的订单 */
export const orderSuppliers = pgTable(
  "order_suppliers",
  {
    orderId: text("order_id").notNull(),
    supplierId: text("supplier_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.orderId, t.supplierId] }), index("order_suppliers_supplier").on(t.supplierId)],
);

/** 买家收货地址等个人信息（来自 OrderPlaced 的私密部分），可依法删除；只有买家本人、相关商家和管理员可读 */
export const orderContacts = pgTable("order_contacts", {
  orderId: text("order_id").primaryKey(),
  contact: jsonb("contact").notNull(),
});
