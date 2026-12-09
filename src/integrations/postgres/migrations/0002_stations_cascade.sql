ALTER TABLE "stations" DROP CONSTRAINT "stations_ticket_id_tickets_id_fk";
--> statement-breakpoint
ALTER TABLE "stations" ADD CONSTRAINT "stations_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;