CREATE SEQUENCE "public"."tickets_key_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "ai_credentials" (
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"secret" text NOT NULL,
	"created" bigint NOT NULL,
	"problem" text,
	"last_failed" bigint,
	CONSTRAINT "ai_credentials_user_id_provider_pk" PRIMARY KEY("user_id","provider")
);
--> statement-breakpoint
CREATE TABLE "api_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"hash" text NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"access" text NOT NULL,
	"expires" bigint NOT NULL,
	"last_used" bigint,
	"created" bigint NOT NULL,
	CONSTRAINT "api_tokens_hash_unique" UNIQUE("hash")
);
--> statement-breakpoint
CREATE TABLE "artifacts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"name" varchar(300) NOT NULL,
	"content" text NOT NULL,
	"user_id" text NOT NULL,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ticket_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"decided_by" text,
	"decided" bigint,
	"comment" text,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pull_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ticket_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"repo" text NOT NULL,
	"number" integer NOT NULL,
	"url" text NOT NULL,
	"merged" bigint,
	"merge_error" text,
	"checks_status" text,
	"failed_checks" jsonb,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL,
	CONSTRAINT "pull_requests_repo_number_unique" UNIQUE("repo","number")
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ticket_id" uuid,
	"ticket_key" text NOT NULL,
	"station" text NOT NULL,
	"attempt" integer NOT NULL,
	"status" text NOT NULL,
	"output" jsonb,
	"reason" text,
	"job_name" text,
	"model" text,
	"input_tokens" bigint,
	"output_tokens" bigint,
	"reasoning_tokens" bigint,
	"cache_read_tokens" bigint,
	"cache_write_tokens" bigint,
	"cost_usd" numeric(12, 6),
	"started" bigint,
	"finished" bigint,
	"paid_by" text,
	"fallback_reason" text,
	"token_given" bigint,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL,
	CONSTRAINT "runs_ticket_id_station_attempt_unique" UNIQUE("ticket_id","station","attempt"),
	CONSTRAINT "runs_cost_usd_check" CHECK ("runs"."cost_usd" >= 0),
	CONSTRAINT "runs_tokens_check" CHECK ("runs"."input_tokens" >= 0 and "runs"."output_tokens" >= 0 and "runs"."reasoning_tokens" >= 0 and "runs"."cache_read_tokens" >= 0 and "runs"."cache_write_tokens" >= 0)
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"expires" bigint NOT NULL,
	"created" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ticket_artifacts" (
	"ticket_id" uuid NOT NULL,
	"artifact_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"created" bigint NOT NULL,
	CONSTRAINT "ticket_artifacts_ticket_id_artifact_id_pk" PRIMARY KEY("ticket_id","artifact_id")
);
--> statement-breakpoint
CREATE TABLE "tickets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"type" text NOT NULL,
	"status" text NOT NULL,
	"origin" text NOT NULL,
	"risk_level" text,
	"risk_reason" text,
	"organization" text,
	"repositories" text[] NOT NULL,
	"tags" text[] NOT NULL,
	"priority" text,
	"dod" text[] NOT NULL,
	"project_id" uuid,
	"pipeline_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"station" text NOT NULL,
	"auto_approve" boolean NOT NULL,
	"pipeline" jsonb NOT NULL,
	"rank" double precision DEFAULT -floor(extract(epoch from clock_timestamp()) * 1000) NOT NULL,
	"cost_cap_usd" numeric(12, 6),
	"checks_rounds" integer DEFAULT 0 NOT NULL,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL,
	CONSTRAINT "tickets_key_unique" UNIQUE("key"),
	CONSTRAINT "tickets_cost_cap_usd_check" CHECK ("tickets"."cost_cap_usd" >= 0),
	CONSTRAINT "tickets_organization_lower_check" CHECK ("tickets"."organization" = lower("tickets"."organization"))
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text,
	"nickname" text,
	"role" text NOT NULL,
	"status" text NOT NULL,
	"subject" text,
	"invited_by" text,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_email_lower_check" CHECK ("users"."email" = lower("users"."email"))
);
--> statement-breakpoint
CREATE TABLE "webhook_deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"delivery_id" text NOT NULL,
	"created" bigint NOT NULL,
	CONSTRAINT "webhook_deliveries_provider_delivery_id_unique" UNIQUE("provider","delivery_id")
);
--> statement-breakpoint
ALTER TABLE "ai_credentials" ADD CONSTRAINT "ai_credentials_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gates" ADD CONSTRAINT "gates_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD CONSTRAINT "pull_requests_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD CONSTRAINT "pull_requests_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_artifacts" ADD CONSTRAINT "ticket_artifacts_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_artifacts" ADD CONSTRAINT "ticket_artifacts_artifact_id_artifacts_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "public"."artifacts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "api_tokens_user_id_idx" ON "api_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "gates_ticket_kind_status_created_idx" ON "gates" USING btree ("ticket_id","kind","status","created");--> statement-breakpoint
CREATE UNIQUE INDEX "gates_open_idx" ON "gates" USING btree ("ticket_id","kind") WHERE "gates"."status" = 'open';--> statement-breakpoint
CREATE INDEX "pull_requests_run_id_idx" ON "pull_requests" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "pull_requests_ticket_id_idx" ON "pull_requests" USING btree ("ticket_id");--> statement-breakpoint
CREATE UNIQUE INDEX "runs_open_run_idx" ON "runs" USING btree ("ticket_id") WHERE "runs"."status" in ('requested', 'running');--> statement-breakpoint
CREATE INDEX "runs_finished_idx" ON "runs" USING btree ("finished");--> statement-breakpoint
CREATE INDEX "sessions_user_id_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_expires_idx" ON "sessions" USING btree ("expires");--> statement-breakpoint
CREATE INDEX "ticket_artifacts_artifact_id_idx" ON "ticket_artifacts" USING btree ("artifact_id");