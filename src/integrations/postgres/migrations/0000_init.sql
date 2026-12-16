CREATE SEQUENCE "public"."tickets_key_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "artifacts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"name" varchar(300) NOT NULL,
	"url" varchar(512) NOT NULL,
	"user_id" text NOT NULL,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL,
	CONSTRAINT "artifacts_url_unique" UNIQUE("url")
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
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL,
	CONSTRAINT "pull_requests_repo_number_unique" UNIQUE("repo","number")
);
--> statement-breakpoint
CREATE TABLE "stations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ticket_id" uuid NOT NULL,
	"name" text NOT NULL,
	"status" text NOT NULL,
	"attempt" integer NOT NULL,
	"output" jsonb,
	"reason" text,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL,
	CONSTRAINT "stations_ticket_id_name_attempt_unique" UNIQUE("ticket_id","name","attempt")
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
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL,
	CONSTRAINT "tickets_key_unique" UNIQUE("key")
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
ALTER TABLE "gates" ADD CONSTRAINT "gates_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD CONSTRAINT "pull_requests_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD CONSTRAINT "pull_requests_run_id_stations_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."stations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stations" ADD CONSTRAINT "stations_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_artifacts" ADD CONSTRAINT "ticket_artifacts_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_artifacts" ADD CONSTRAINT "ticket_artifacts_artifact_id_artifacts_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "public"."artifacts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gates_ticket_kind_status_created_idx" ON "gates" USING btree ("ticket_id","kind","status","created");--> statement-breakpoint
CREATE UNIQUE INDEX "gates_open_idx" ON "gates" USING btree ("ticket_id","kind") WHERE "gates"."status" = 'open';--> statement-breakpoint
CREATE INDEX "pull_requests_run_id_idx" ON "pull_requests" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "pull_requests_ticket_id_idx" ON "pull_requests" USING btree ("ticket_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stations_open_run_idx" ON "stations" USING btree ("ticket_id") WHERE "stations"."status" in ('requested', 'running');--> statement-breakpoint
CREATE INDEX "ticket_artifacts_artifact_id_idx" ON "ticket_artifacts" USING btree ("artifact_id");