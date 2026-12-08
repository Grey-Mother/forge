CREATE TABLE "stations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ticket_id" uuid NOT NULL,
	"name" text NOT NULL,
	"status" text NOT NULL,
	"attempt" integer NOT NULL,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL,
	CONSTRAINT "stations_ticket_id_name_attempt_unique" UNIQUE("ticket_id","name","attempt")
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
	"config_version" integer,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL,
	CONSTRAINT "tickets_key_unique" UNIQUE("key")
);
--> statement-breakpoint
ALTER TABLE "stations" ADD CONSTRAINT "stations_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;