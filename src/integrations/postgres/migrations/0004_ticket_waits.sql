CREATE TABLE "ticket_waits" (
	"ticket_id" uuid NOT NULL,
	"waits_for_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"created" bigint NOT NULL,
	CONSTRAINT "ticket_waits_ticket_id_waits_for_id_pk" PRIMARY KEY("ticket_id","waits_for_id"),
	CONSTRAINT "ticket_waits_self_check" CHECK ("ticket_waits"."ticket_id" <> "ticket_waits"."waits_for_id")
);
--> statement-breakpoint
ALTER TABLE "ticket_waits" ADD CONSTRAINT "ticket_waits_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_waits" ADD CONSTRAINT "ticket_waits_waits_for_id_tickets_id_fk" FOREIGN KEY ("waits_for_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ticket_waits_waits_for_id_idx" ON "ticket_waits" USING btree ("waits_for_id");