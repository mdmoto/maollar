CREATE TABLE IF NOT EXISTS "search_misses" (
	"phrase" text PRIMARY KEY NOT NULL,
	"lang" text NOT NULL,
	"count" integer DEFAULT 1 NOT NULL,
	"first_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "search_misses_count" ON "search_misses" USING btree ("count");