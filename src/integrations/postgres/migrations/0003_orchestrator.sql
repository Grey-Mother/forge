CREATE TABLE "gates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ticket_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"decided_by" text,
	"decided_at" bigint,
	"comment" text,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "stations" ADD COLUMN "output" jsonb;--> statement-breakpoint
ALTER TABLE "stations" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "gates" ADD CONSTRAINT "gates_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gates_ticket_kind_status_created_idx" ON "gates" USING btree ("ticket_id","kind","status","created");--> statement-breakpoint
CREATE INDEX "stations_open_status_idx" ON "stations" USING btree ("status") WHERE "stations"."status" in ('requested', 'running');