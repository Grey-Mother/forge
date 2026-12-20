ALTER TABLE "tickets" ADD COLUMN "cost_cap_usd" numeric(12, 6);--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_cost_cap_usd_check" CHECK ("tickets"."cost_cap_usd" >= 0);