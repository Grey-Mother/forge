-- NOTE: a lock wait fails the deploy's migration instead of hanging it; it lasts the migrator's whole transaction
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ticket_id" uuid,
	"ticket_key" text NOT NULL,
	"name" text NOT NULL,
	"attempt" integer NOT NULL,
	"status" text NOT NULL,
	"job_name" text,
	"model" text,
	"input_tokens" bigint,
	"output_tokens" bigint,
	"reasoning_tokens" bigint,
	"cache_read_tokens" bigint,
	"cache_write_tokens" bigint,
	"cost_usd" numeric(12, 6),
	"started" bigint,
	"finished" bigint,
	"created" bigint NOT NULL
);
--> statement-breakpoint
-- NOTE: past usage was never checked, so CASE checks each field before its cast, and a bad cost keeps none
INSERT INTO "runs" (
	"id", "ticket_id", "ticket_key", "name", "attempt", "status", "model", "input_tokens", "output_tokens",
	"reasoning_tokens", "cache_read_tokens", "cache_write_tokens", "cost_usd", "started", "finished", "created"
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
	"stations"."created"
FROM "stations"
	JOIN "tickets" ON "tickets"."id" = "stations"."ticket_id"
	CROSS JOIN LATERAL (SELECT "stations"."output"->'usage' AS "u") AS "usage"
	CROSS JOIN LATERAL (
		SELECT CASE
			WHEN jsonb_typeof("usage"."u"->'cost') = 'number'
				THEN round(("usage"."u"->>'cost')::numeric, 6) BETWEEN 0 AND 999999.999999
			ELSE false
		END AS "valid"
	) AS "checked";--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_cost_usd_check" CHECK ("runs"."cost_usd" >= 0);--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_tokens_check" CHECK ("runs"."input_tokens" >= 0 and "runs"."output_tokens" >= 0 and "runs"."reasoning_tokens" >= 0 and "runs"."cache_read_tokens" >= 0 and "runs"."cache_write_tokens" >= 0);--> statement-breakpoint
-- NOTE: after the backfill, as the foreign key blocks ticket writes until the migration commits
ALTER TABLE "runs" ADD CONSTRAINT "runs_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runs_ticket_id_idx" ON "runs" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "runs_finished_idx" ON "runs" USING btree ("finished");
