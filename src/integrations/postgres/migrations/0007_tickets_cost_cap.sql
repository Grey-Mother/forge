-- NOTE: a lock wait fails the deploy's migration instead of hanging it; it lasts the migrator's whole transaction
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "cost_cap_usd" numeric(12, 6);--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_cost_cap_usd_check" CHECK ("tickets"."cost_cap_usd" >= 0);