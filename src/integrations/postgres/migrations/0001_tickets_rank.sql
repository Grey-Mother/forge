ALTER TABLE "tickets" ADD COLUMN "rank" double precision;--> statement-breakpoint
UPDATE "tickets" SET "rank" = -"created";--> statement-breakpoint
ALTER TABLE "tickets" ALTER COLUMN "rank" SET NOT NULL;
