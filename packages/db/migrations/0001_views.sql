CREATE TABLE "products_view" (
	"id" text PRIMARY KEY NOT NULL,
	"supplier_id" text NOT NULL,
	"status" text NOT NULL,
	"title" jsonb NOT NULL,
	"category" text NOT NULL,
	"description" jsonb NOT NULL,
	"media" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"provenance" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"attestation" jsonb,
	"rejection" jsonb,
	"version" integer NOT NULL,
	"updated_seq" bigint NOT NULL,
	"approved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "skus_view" (
	"id" text PRIMARY KEY NOT NULL,
	"product_id" text NOT NULL,
	"supplier_id" text NOT NULL,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"facts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"cost" jsonb,
	"price" jsonb,
	"price_version" integer DEFAULT 0 NOT NULL,
	"updated_seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "supplier_contacts" (
	"supplier_id" text PRIMARY KEY NOT NULL,
	"contact" jsonb NOT NULL,
	"updated_seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "suppliers_view" (
	"id" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"invited_by" text,
	"company_name" text,
	"company_name_en" text,
	"province" text,
	"city" text,
	"categories" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"description" text,
	"documents" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"provenance" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"attestation" jsonb,
	"rejection" jsonb,
	"version" integer NOT NULL,
	"updated_seq" bigint NOT NULL,
	"approved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "products_view_status_category" ON "products_view" USING btree ("status","category");--> statement-breakpoint
CREATE INDEX "products_view_supplier" ON "products_view" USING btree ("supplier_id");--> statement-breakpoint
CREATE INDEX "skus_view_product" ON "skus_view" USING btree ("product_id");--> statement-breakpoint
CREATE INDEX "suppliers_view_status" ON "suppliers_view" USING btree ("status");