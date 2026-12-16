-- NOTE: a lock wait fails the deploy's migration instead of hanging it, as Database.LOCK_TIMEOUT_MS does for requests
-- NOTE: SET LOCAL lasts for the migrator's whole transaction, so later migrations of the same deploy too
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "stations" RENAME TO "runs";--> statement-breakpoint
ALTER TABLE "runs" RENAME CONSTRAINT "stations_pkey" TO "runs_pkey";--> statement-breakpoint
ALTER TABLE "runs" RENAME CONSTRAINT "stations_ticket_id_name_attempt_unique" TO "runs_ticket_id_name_attempt_unique";--> statement-breakpoint
ALTER TABLE "pull_requests" RENAME CONSTRAINT "pull_requests_run_id_stations_id_fk" TO "pull_requests_run_id_runs_id_fk";--> statement-breakpoint
ALTER INDEX "stations_open_run_idx" RENAME TO "runs_open_run_idx";--> statement-breakpoint
-- NOTE: a run outlives its ticket: ticket_id is set null on delete and ticket_key keeps its key
ALTER TABLE "runs" DROP CONSTRAINT "stations_ticket_id_tickets_id_fk";--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "ticket_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "ticket_key" text;--> statement-breakpoint
UPDATE "runs" SET "ticket_key" = "tickets"."key" FROM "tickets" WHERE "tickets"."id" = "runs"."ticket_id";--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "ticket_key" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "job_name" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "model" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "input_tokens" bigint;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "output_tokens" bigint;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "reasoning_tokens" bigint;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "cache_read_tokens" bigint;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "cache_write_tokens" bigint;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "cost_usd" numeric(12, 6);--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "started" bigint;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "finished" bigint;--> statement-breakpoint
-- NOTE: past usage was never checked, so CASE checks each field before its cast and bad data is skipped
UPDATE "runs" SET
	"cost_usd" = ("usage"."u"->>'cost')::numeric(12, 6),
	"model" = CASE
		WHEN jsonb_typeof("usage"."u"->'model') = 'string' THEN "usage"."u"->>'model'
	END,
	"input_tokens" = CASE
		WHEN jsonb_typeof("usage"."u"->'input_tokens') <> 'number' THEN NULL
		WHEN ("usage"."u"->>'input_tokens')::numeric % 1 = 0
			AND ("usage"."u"->>'input_tokens')::numeric BETWEEN 0 AND 9007199254740991
			THEN ("usage"."u"->>'input_tokens')::numeric::bigint
	END,
	"output_tokens" = CASE
		WHEN jsonb_typeof("usage"."u"->'output_tokens') <> 'number' THEN NULL
		WHEN ("usage"."u"->>'output_tokens')::numeric % 1 = 0
			AND ("usage"."u"->>'output_tokens')::numeric BETWEEN 0 AND 9007199254740991
			THEN ("usage"."u"->>'output_tokens')::numeric::bigint
	END,
	"reasoning_tokens" = CASE
		WHEN jsonb_typeof("usage"."u"->'reasoning_tokens') <> 'number' THEN NULL
		WHEN ("usage"."u"->>'reasoning_tokens')::numeric % 1 = 0
			AND ("usage"."u"->>'reasoning_tokens')::numeric BETWEEN 0 AND 9007199254740991
			THEN ("usage"."u"->>'reasoning_tokens')::numeric::bigint
	END,
	"cache_read_tokens" = CASE
		WHEN jsonb_typeof("usage"."u"->'cache_read_tokens') <> 'number' THEN NULL
		WHEN ("usage"."u"->>'cache_read_tokens')::numeric % 1 = 0
			AND ("usage"."u"->>'cache_read_tokens')::numeric BETWEEN 0 AND 9007199254740991
			THEN ("usage"."u"->>'cache_read_tokens')::numeric::bigint
	END,
	"cache_write_tokens" = CASE
		WHEN jsonb_typeof("usage"."u"->'cache_write_tokens') <> 'number' THEN NULL
		WHEN ("usage"."u"->>'cache_write_tokens')::numeric % 1 = 0
			AND ("usage"."u"->>'cache_write_tokens')::numeric BETWEEN 0 AND 9007199254740991
			THEN ("usage"."u"->>'cache_write_tokens')::numeric::bigint
	END
FROM (SELECT "id", "output"->'usage' AS "u" FROM "runs") AS "usage"
WHERE "usage"."id" = "runs"."id"
	AND CASE
		WHEN jsonb_typeof("usage"."u"->'cost') = 'number'
			THEN round(("usage"."u"->>'cost')::numeric, 6) BETWEEN 0 AND 999999.999999
		ELSE false
	END;--> statement-breakpoint
-- NOTE: an ended run's modified is when it finished, except a cancelled build whose late output moved it later
UPDATE "runs" SET "finished" = "modified" WHERE "status" IN ('succeeded', 'incomplete', 'failed');--> statement-breakpoint
CREATE INDEX "runs_finished_idx" ON "runs" USING btree ("finished");--> statement-breakpoint
-- NOTE: the previous version's pods serve until the rollout ends (migrate-job.yaml), so they keep the stations
-- name as a view and this trigger fills what they do not set; a migration of the next release drops both
CREATE VIEW "stations" AS
	SELECT "id", "ticket_id", "name", "status", "attempt", "output", "reason", "created", "modified" FROM "runs";--> statement-breakpoint
CREATE FUNCTION "runs_previous_version"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	"now" bigint := floor(extract(epoch from clock_timestamp()) * 1000);
	"open" boolean := TG_OP = 'UPDATE' AND OLD."status" IN ('requested', 'running');
BEGIN
	IF TG_OP = 'INSERT' AND NEW."ticket_key" IS NULL THEN
		SELECT "key" INTO NEW."ticket_key" FROM "tickets" WHERE "id" = NEW."ticket_id";
	END IF;
	-- NOTE: a ticket the previous version deleted ends its open runs as this version's delete does
	IF "open" AND OLD."ticket_id" IS NOT NULL AND NEW."ticket_id" IS NULL
		AND NEW."status" IN ('requested', 'running') THEN
		NEW."status" := 'failed';
		NEW."reason" := 'ticket deleted';
		NEW."modified" := "now";
	END IF;
	IF "open" AND OLD."status" = 'requested' AND NEW."status" = 'running' AND NEW."started" IS NULL THEN
		NEW."started" := NEW."modified";
	END IF;
	IF "open" AND NEW."status" IN ('succeeded', 'incomplete', 'failed') AND NEW."finished" IS NULL THEN
		NEW."finished" := NEW."modified";
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "runs_previous_version" BEFORE INSERT OR UPDATE ON "runs"
	FOR EACH ROW EXECUTE FUNCTION "runs_previous_version"();
