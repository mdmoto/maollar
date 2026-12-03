CREATE TABLE "action_codes" (
	"id" text PRIMARY KEY NOT NULL,
	"buyer_ref" text NOT NULL,
	"action" text NOT NULL,
	"digest" text NOT NULL,
	"code_hash" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "buyer_security" (
	"buyer_ref" text PRIMARY KEY NOT NULL,
	"totp_secret" text,
	"totp_pending" text,
	"totp_enabled_at" timestamp with time zone,
	"totp_last_step" bigint,
	"totp_failures" integer DEFAULT 0 NOT NULL,
	"totp_locked_until" timestamp with time zone,
	"anti_phishing" text,
	"hold_until" timestamp with time zone,
	"hold_reason" text,
	"frozen_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chain_snapshots" (
	"id" text PRIMARY KEY NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"network" text NOT NULL,
	"mint" text NOT NULL,
	"mint_supply" numeric(38, 8) NOT NULL,
	"reserve_balance" numeric(38, 8) NOT NULL,
	"hot_balance" numeric(38, 8) NOT NULL,
	"ledger_onchain" numeric(38, 8) NOT NULL,
	"ok" boolean NOT NULL,
	"detail" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "exchange_control_view" (
	"id" integer PRIMARY KEY NOT NULL,
	"paused" boolean NOT NULL,
	"reason" text,
	"changed_at" timestamp with time zone NOT NULL,
	"changed_by" text NOT NULL,
	"updated_seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "exchange_entries" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"buyer_ref" text NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "exchanges_view" (
	"exchange_id" text PRIMARY KEY NOT NULL,
	"buyer_ref" text NOT NULL,
	"amount" numeric(38, 8) NOT NULL,
	"address" text NOT NULL,
	"status" text NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"tx_signature" text,
	"reason" text,
	"updated_seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payout_addresses_view" (
	"buyer_ref" text PRIMARY KEY NOT NULL,
	"address" text NOT NULL,
	"wallet" text NOT NULL,
	"bound_at" timestamp with time zone NOT NULL,
	"pending_address" text,
	"pending_wallet" text,
	"pending_effective_at" timestamp with time zone,
	"updated_seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payout_attempts" (
	"exchange_id" text NOT NULL,
	"attempt" integer NOT NULL,
	"signature" text NOT NULL,
	"last_valid_block_height" bigint NOT NULL,
	"address" text NOT NULL,
	"amount" numeric(38, 8) NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "payout_attempts_exchange_id_attempt_pk" PRIMARY KEY("exchange_id","attempt")
);
--> statement-breakpoint
CREATE TABLE "wallet_nonces" (
	"nonce" text PRIMARY KEY NOT NULL,
	"buyer_ref" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "action_codes_buyer" ON "action_codes" USING btree ("buyer_ref","action","created_at");--> statement-breakpoint
CREATE INDEX "action_codes_hash" ON "action_codes" USING btree ("code_hash");--> statement-breakpoint
CREATE INDEX "exchanges_buyer" ON "exchanges_view" USING btree ("buyer_ref","requested_at");--> statement-breakpoint
CREATE INDEX "exchanges_status" ON "exchanges_view" USING btree ("status","requested_at");--> statement-breakpoint
CREATE INDEX "payout_attempts_signature" ON "payout_attempts" USING btree ("signature");