-- the ticket first, as forge locks them, so a report of a pod still running cannot deadlock with this
ALTER TABLE "tickets" ADD COLUMN "checks_rounds" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "checks_status" text;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "failed_checks" jsonb;