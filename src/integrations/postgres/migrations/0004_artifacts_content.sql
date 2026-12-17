-- NOTE: a lock wait fails the deploy's migration instead of hanging it; it lasts the migrator's whole transaction
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "content" text;--> statement-breakpoint
-- NOTE: an artifact saved before content keeps its link as its content, so nothing is lost
UPDATE "artifacts" SET "content" = "url";--> statement-breakpoint
ALTER TABLE "artifacts" ALTER COLUMN "content" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "artifacts" DROP CONSTRAINT "artifacts_url_unique";--> statement-breakpoint
ALTER TABLE "artifacts" DROP COLUMN "url";
