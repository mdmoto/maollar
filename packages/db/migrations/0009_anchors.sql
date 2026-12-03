CREATE TABLE "anchor_attempts" (
	"network" text NOT NULL,
	"tree_size" bigint NOT NULL,
	"attempt" integer NOT NULL,
	"signature" text NOT NULL,
	"last_valid_block_height" bigint NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "anchor_attempts_network_tree_size_attempt_pk" PRIMARY KEY("network","tree_size","attempt")
);
--> statement-breakpoint
CREATE TABLE "anchors_view" (
	"network" text NOT NULL,
	"tree_size" bigint NOT NULL,
	"root_hash" text NOT NULL,
	"tx_signature" text NOT NULL,
	"anchored_at" timestamp with time zone NOT NULL,
	"updated_seq" bigint NOT NULL,
	CONSTRAINT "anchors_view_network_tree_size_pk" PRIMARY KEY("network","tree_size")
);
