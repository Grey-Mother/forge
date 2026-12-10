-- Rows saved before the run statuses existed: a station marked done counts as succeeded, any other
-- status outside the run statuses as failed.
UPDATE "stations" SET "status" = 'succeeded' WHERE "status" = 'done';--> statement-breakpoint
UPDATE "stations" SET "status" = 'failed' WHERE "status" NOT IN ('requested', 'running', 'succeeded', 'incomplete', 'failed');--> statement-breakpoint
-- Tickets saved before the pipeline existed wait at ready/intake, and nothing will ever start them.
-- Their stations go with them (ON DELETE CASCADE).
DELETE FROM "tickets" WHERE "status" = 'ready' AND "station" = 'intake';--> statement-breakpoint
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
ALTER TABLE "stations" ADD COLUMN "output" jsonb;--> statement-breakpoint
ALTER TABLE "stations" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "gates" ADD CONSTRAINT "gates_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gates_ticket_kind_status_created_idx" ON "gates" USING btree ("ticket_id","kind","status","created");--> statement-breakpoint
CREATE UNIQUE INDEX "stations_open_run_idx" ON "stations" USING btree ("ticket_id") WHERE "stations"."status" in ('requested', 'running');