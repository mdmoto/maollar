CREATE TABLE "event_private" (
	"seq" bigint PRIMARY KEY NOT NULL,
	"salt" text NOT NULL,
	"payload" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events" (
	"seq" bigint PRIMARY KEY NOT NULL,
	"stream_type" text NOT NULL,
	"stream_id" text NOT NULL,
	"stream_version" integer NOT NULL,
	"type" text NOT NULL,
	"schema_version" smallint DEFAULT 1 NOT NULL,
	"public" jsonb NOT NULL,
	"private_commitment" text,
	"actor" jsonb NOT NULL,
	"causation_id" text,
	"correlation_id" text,
	"idempotency_scope" text,
	"idempotency_key" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"leaf_hash" text NOT NULL,
	CONSTRAINT "events_stream_version_positive" CHECK ("events"."stream_version" > 0)
);
--> statement-breakpoint
CREATE TABLE "gmv_state" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"progress" numeric(38, 8) DEFAULT '0' NOT NULL,
	"deficit" numeric(38, 8) DEFAULT '0' NOT NULL,
	"seq" bigint,
	CONSTRAINT "gmv_state_single_row" CHECK ("gmv_state"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "ledger_accounts" (
	"code" text PRIMARY KEY NOT NULL,
	"asset" text NOT NULL,
	"no_negative" boolean DEFAULT false NOT NULL,
	"locked" boolean DEFAULT false NOT NULL,
	"created_seq" bigint NOT NULL,
	CONSTRAINT "ledger_accounts_asset_prefix" CHECK (split_part("ledger_accounts"."code", ':', 1) = "ledger_accounts"."asset")
);
--> statement-breakpoint
CREATE TABLE "ledger_balances" (
	"account" text PRIMARY KEY NOT NULL,
	"debits_pending" numeric(38, 8) DEFAULT '0' NOT NULL,
	"debits_posted" numeric(38, 8) DEFAULT '0' NOT NULL,
	"credits_pending" numeric(38, 8) DEFAULT '0' NOT NULL,
	"credits_posted" numeric(38, 8) DEFAULT '0' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ledger_transfers" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigint NOT NULL,
	"kind" text NOT NULL,
	"pending_id" text,
	"debit" text NOT NULL,
	"credit" text NOT NULL,
	"asset" text NOT NULL,
	"amount" numeric(38, 8) NOT NULL,
	"code" text NOT NULL,
	"ref" text,
	CONSTRAINT "ledger_transfers_amount_positive" CHECK ("ledger_transfers"."amount" > 0),
	CONSTRAINT "ledger_transfers_distinct_accounts" CHECK ("ledger_transfers"."debit" <> "ledger_transfers"."credit"),
	CONSTRAINT "ledger_transfers_pending_ref" CHECK (("ledger_transfers"."kind" in ('post', 'void')) = ("ledger_transfers"."pending_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "log_state" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"next_seq" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "log_state_single_row" CHECK ("log_state"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "tree_heads" (
	"tree_size" bigint PRIMARY KEY NOT NULL,
	"root_hash" text NOT NULL,
	"signed_at" timestamp with time zone NOT NULL,
	"key_id" text NOT NULL,
	"signature" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "event_private" ADD CONSTRAINT "event_private_seq_events_seq_fk" FOREIGN KEY ("seq") REFERENCES "public"."events"("seq") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_balances" ADD CONSTRAINT "ledger_balances_account_ledger_accounts_code_fk" FOREIGN KEY ("account") REFERENCES "public"."ledger_accounts"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transfers" ADD CONSTRAINT "ledger_transfers_seq_events_seq_fk" FOREIGN KEY ("seq") REFERENCES "public"."events"("seq") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transfers" ADD CONSTRAINT "ledger_transfers_debit_ledger_accounts_code_fk" FOREIGN KEY ("debit") REFERENCES "public"."ledger_accounts"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transfers" ADD CONSTRAINT "ledger_transfers_credit_ledger_accounts_code_fk" FOREIGN KEY ("credit") REFERENCES "public"."ledger_accounts"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "events_stream_version" ON "events" USING btree ("stream_type","stream_id","stream_version");--> statement-breakpoint
CREATE UNIQUE INDEX "events_idempotency" ON "events" USING btree ("idempotency_scope","idempotency_key");--> statement-breakpoint
CREATE INDEX "events_type" ON "events" USING btree ("type");--> statement-breakpoint
CREATE INDEX "events_order" ON "events" USING btree (("public"->>'orderId'));--> statement-breakpoint
CREATE UNIQUE INDEX "events_one_capture_per_order" ON "events" USING btree (("public"->>'orderId')) WHERE "events"."type" = 'PaymentCaptured';--> statement-breakpoint
CREATE INDEX "ledger_transfers_seq" ON "ledger_transfers" USING btree ("seq");--> statement-breakpoint
CREATE INDEX "ledger_transfers_ref" ON "ledger_transfers" USING btree ("ref");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_transfers_resolve_once" ON "ledger_transfers" USING btree ("pending_id") WHERE "ledger_transfers"."kind" in ('post', 'void');--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_transfers_issue_once" ON "ledger_transfers" USING btree ("ref") WHERE "ledger_transfers"."code" = 'mao.issue';