CREATE TABLE "order_contacts" (
	"order_id" text PRIMARY KEY NOT NULL,
	"contact" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_suppliers" (
	"order_id" text NOT NULL,
	"supplier_id" text NOT NULL,
	CONSTRAINT "order_suppliers_order_id_supplier_id_pk" PRIMARY KEY("order_id","supplier_id")
);
--> statement-breakpoint
CREATE TABLE "orders_view" (
	"id" text PRIMARY KEY NOT NULL,
	"buyer_ref" text NOT NULL,
	"market" text NOT NULL,
	"status" text NOT NULL,
	"lines" jsonb NOT NULL,
	"shipping" jsonb NOT NULL,
	"totals" jsonb NOT NULL,
	"payment" jsonb,
	"shipments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"refunds" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"placed_by" jsonb NOT NULL,
	"version" integer NOT NULL,
	"updated_seq" bigint NOT NULL,
	"placed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shipping_view" (
	"supplier_id" text NOT NULL,
	"market" text NOT NULL,
	"rule" jsonb NOT NULL,
	"updated_seq" bigint NOT NULL,
	CONSTRAINT "shipping_view_supplier_id_market_pk" PRIMARY KEY("supplier_id","market")
);
--> statement-breakpoint
CREATE INDEX "order_suppliers_supplier" ON "order_suppliers" USING btree ("supplier_id");--> statement-breakpoint
CREATE INDEX "orders_view_buyer" ON "orders_view" USING btree ("buyer_ref");--> statement-breakpoint
CREATE INDEX "orders_view_status" ON "orders_view" USING btree ("status");