-- NOTE: a lock wait fails the deploy's migration instead of hanging it; it lasts the migrator's whole transaction
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "token_given" bigint;