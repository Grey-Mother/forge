ALTER TABLE "stations" RENAME TO "runs";--> statement-breakpoint
ALTER TABLE "runs" RENAME CONSTRAINT "stations_pkey" TO "runs_pkey";--> statement-breakpoint
ALTER TABLE "runs" RENAME CONSTRAINT "stations_ticket_id_name_attempt_unique" TO "runs_ticket_id_name_attempt_unique";--> statement-breakpoint
ALTER TABLE "runs" RENAME CONSTRAINT "stations_ticket_id_tickets_id_fk" TO "runs_ticket_id_tickets_id_fk";--> statement-breakpoint
ALTER TABLE "pull_requests" RENAME CONSTRAINT "pull_requests_run_id_stations_id_fk" TO "pull_requests_run_id_runs_id_fk";--> statement-breakpoint
ALTER INDEX "stations_open_run_idx" RENAME TO "runs_open_run_idx";
