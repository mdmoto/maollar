CREATE TABLE IF NOT EXISTS "media_variants" (
	"sha256" text NOT NULL,
	"width" integer NOT NULL,
	"variant_sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_variants_sha256_width_pk" PRIMARY KEY("sha256","width")
);
