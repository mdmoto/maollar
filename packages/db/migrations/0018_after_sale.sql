ALTER TABLE "orders_view" ADD COLUMN IF NOT EXISTS "delivered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders_view" ADD COLUMN IF NOT EXISTS "after_sale" jsonb;--> statement-breakpoint
-- 已经确认收货的订单补上确认时间（从账本事件取），可重复执行
UPDATE "orders_view" o SET "delivered_at" = e."occurred_at"
  FROM "events" e
 WHERE e."type" = 'DeliveryConfirmed' AND e."public"->>'orderId' = o."id" AND o."delivered_at" IS NULL;
