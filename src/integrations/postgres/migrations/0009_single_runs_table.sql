-- NOTE: a lock wait fails the deploy's migration instead of hanging it; it lasts the migrator's whole transaction
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- NOTE: no report may land in stations between the copy and the drop
LOCK TABLE "tickets", "stations", "runs", "pull_requests" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
ALTER TABLE "runs" RENAME COLUMN "name" TO "station";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "output" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "modified" bigint;--> statement-breakpoint
-- NOTE: stations is the truth of a run's state, so this also adds or repairs the runs rows 0003's rollout left missing or stale
INSERT INTO "runs" (
	"id", "ticket_id", "ticket_key", "station", "attempt", "status", "model", "input_tokens", "output_tokens",
	"reasoning_tokens", "cache_read_tokens", "cache_write_tokens", "cost_usd", "started", "finished", "created",
	"output", "reason", "modified"
)
SELECT
	"stations"."id",
	"stations"."ticket_id",
	"tickets"."key",
	"stations"."name",
	"stations"."attempt",
	"stations"."status",
	CASE WHEN "checked"."valid" AND jsonb_typeof("usage"."u"->'model') = 'string' THEN "usage"."u"->>'model' END,
	CASE
		WHEN NOT "checked"."valid" OR jsonb_typeof("usage"."u"->'input_tokens') <> 'number' THEN NULL
		WHEN ("usage"."u"->>'input_tokens')::numeric % 1 = 0
			AND ("usage"."u"->>'input_tokens')::numeric BETWEEN 0 AND 9007199254740991
			THEN ("usage"."u"->>'input_tokens')::numeric::bigint
	END,
	CASE
		WHEN NOT "checked"."valid" OR jsonb_typeof("usage"."u"->'output_tokens') <> 'number' THEN NULL
		WHEN ("usage"."u"->>'output_tokens')::numeric % 1 = 0
			AND ("usage"."u"->>'output_tokens')::numeric BETWEEN 0 AND 9007199254740991
			THEN ("usage"."u"->>'output_tokens')::numeric::bigint
	END,
	CASE
		WHEN NOT "checked"."valid" OR jsonb_typeof("usage"."u"->'reasoning_tokens') <> 'number' THEN NULL
		WHEN ("usage"."u"->>'reasoning_tokens')::numeric % 1 = 0
			AND ("usage"."u"->>'reasoning_tokens')::numeric BETWEEN 0 AND 9007199254740991
			THEN ("usage"."u"->>'reasoning_tokens')::numeric::bigint
	END,
	CASE
		WHEN NOT "checked"."valid" OR jsonb_typeof("usage"."u"->'cache_read_tokens') <> 'number' THEN NULL
		WHEN ("usage"."u"->>'cache_read_tokens')::numeric % 1 = 0
			AND ("usage"."u"->>'cache_read_tokens')::numeric BETWEEN 0 AND 9007199254740991
			THEN ("usage"."u"->>'cache_read_tokens')::numeric::bigint
	END,
	CASE
		WHEN NOT "checked"."valid" OR jsonb_typeof("usage"."u"->'cache_write_tokens') <> 'number' THEN NULL
		WHEN ("usage"."u"->>'cache_write_tokens')::numeric % 1 = 0
			AND ("usage"."u"->>'cache_write_tokens')::numeric BETWEEN 0 AND 9007199254740991
			THEN ("usage"."u"->>'cache_write_tokens')::numeric::bigint
	END,
	CASE WHEN "checked"."valid" THEN ("usage"."u"->>'cost')::numeric(12, 6) END,
	CASE WHEN "stations"."status" = 'running' THEN "stations"."modified" END,
	CASE WHEN "stations"."status" IN ('succeeded', 'incomplete', 'failed') THEN "stations"."modified" END,
	"stations"."created",
	"stations"."output",
	"stations"."reason",
	"stations"."modified"
FROM "stations"
	JOIN "tickets" ON "tickets"."id" = "stations"."ticket_id"
	CROSS JOIN LATERAL (SELECT "stations"."output"->'usage' AS "u") AS "usage"
	CROSS JOIN LATERAL (
		SELECT CASE
			WHEN jsonb_typeof("usage"."u"->'cost') = 'number'
				THEN round(("usage"."u"->>'cost')::numeric, 6) BETWEEN 0 AND 999999.999999
			ELSE false
		END AS "valid"
	) AS "checked"
ON CONFLICT ("id") DO UPDATE SET
	"status" = excluded."status",
	"model" = coalesce("runs"."model", excluded."model"),
	"input_tokens" = coalesce("runs"."input_tokens", excluded."input_tokens"),
	"output_tokens" = coalesce("runs"."output_tokens", excluded."output_tokens"),
	"reasoning_tokens" = coalesce("runs"."reasoning_tokens", excluded."reasoning_tokens"),
	"cache_read_tokens" = coalesce("runs"."cache_read_tokens", excluded."cache_read_tokens"),
	"cache_write_tokens" = coalesce("runs"."cache_write_tokens", excluded."cache_write_tokens"),
	"cost_usd" = coalesce("runs"."cost_usd", excluded."cost_usd"),
	"started" = coalesce("runs"."started", excluded."started"),
	"finished" = coalesce("runs"."finished", excluded."finished"),
	"output" = excluded."output",
	"reason" = excluded."reason",
	"modified" = excluded."modified";--> statement-breakpoint
-- NOTE: a run left open by a ticket deleted during 0003's rollout gets its end, as finishRuns gives it
UPDATE "runs" SET "status" = 'failed', "finished" = coalesce("finished", "started", "created") WHERE "ticket_id" IS NULL AND "status" IN ('requested', 'running');--> statement-breakpoint
-- NOTE: the runs of deleted tickets, which have no stations row
UPDATE "runs" SET "modified" = coalesce("finished", "started", "created") WHERE "modified" IS NULL;--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "modified" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "pull_requests" DROP CONSTRAINT "pull_requests_run_id_stations_id_fk";--> statement-breakpoint
ALTER TABLE "pull_requests" ADD CONSTRAINT "pull_requests_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
DROP TABLE "stations";--> statement-breakpoint
DROP INDEX "runs_ticket_id_idx";--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_ticket_id_station_attempt_unique" UNIQUE("ticket_id","station","attempt");--> statement-breakpoint
CREATE UNIQUE INDEX "runs_open_run_idx" ON "runs" USING btree ("ticket_id") WHERE "runs"."status" in ('requested', 'running');
