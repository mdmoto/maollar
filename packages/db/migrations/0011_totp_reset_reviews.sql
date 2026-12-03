CREATE TABLE "totp_reset_reviews" (
	"id" text PRIMARY KEY NOT NULL,
	"buyer_ref" text NOT NULL,
	"status" text NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by" text,
	"note" text
);
--> statement-breakpoint
CREATE INDEX "totp_reset_reviews_status" ON "totp_reset_reviews" USING btree ("status","requested_at");--> statement-breakpoint
CREATE INDEX "totp_reset_reviews_buyer" ON "totp_reset_reviews" USING btree ("buyer_ref");