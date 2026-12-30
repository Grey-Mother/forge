CREATE TABLE "daily_reports" (
	"day" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"covered_from" bigint NOT NULL,
	"covered_until" bigint NOT NULL,
	"claimed" bigint,
	"reason" text,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL
);
