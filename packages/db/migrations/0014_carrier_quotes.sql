CREATE TABLE IF NOT EXISTS "carrier_quotes" (
	"key" text PRIMARY KEY NOT NULL,
	"routes" jsonb NOT NULL,
	"quoted_at" timestamp with time zone DEFAULT now() NOT NULL
);
