ALTER TABLE "pull_requests" ADD COLUMN "checks_status" text;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "failed_checks" jsonb;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "checks_rounds" integer DEFAULT 0 NOT NULL;