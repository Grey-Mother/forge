DROP INDEX "tickets_parent_id_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "tickets_parent_id_part_number_idx" ON "tickets" USING btree ("parent_id","part_number");--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_part_number_check" CHECK ("tickets"."parent_id" is null or ("tickets"."part_number" is not null and "tickets"."part_number" >= 1));