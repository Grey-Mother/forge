CREATE TABLE "plan_comments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ticket_id" uuid NOT NULL,
	"artifact_id" uuid NOT NULL,
	"plan_version" bigint NOT NULL,
	"start_line" integer NOT NULL,
	"end_line" integer NOT NULL,
	"quote" text NOT NULL,
	"section" text,
	"body" text NOT NULL,
	"anchor" jsonb,
	"user_id" text NOT NULL,
	"sent" bigint,
	"sent_gate_id" uuid,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL,
	CONSTRAINT "plan_comments_lines_check" CHECK ("plan_comments"."start_line" >= 1 and "plan_comments"."end_line" >= "plan_comments"."start_line"),
	CONSTRAINT "plan_comments_sent_check" CHECK (("plan_comments"."sent" is null) = ("plan_comments"."sent_gate_id" is null))
);
--> statement-breakpoint
ALTER TABLE "plan_comments" ADD CONSTRAINT "plan_comments_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_comments" ADD CONSTRAINT "plan_comments_artifact_id_artifacts_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "public"."artifacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_comments" ADD CONSTRAINT "plan_comments_sent_gate_id_gates_id_fk" FOREIGN KEY ("sent_gate_id") REFERENCES "public"."gates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "plan_comments_ticket_created_idx" ON "plan_comments" USING btree ("ticket_id","created");--> statement-breakpoint
CREATE INDEX "plan_comments_unsent_idx" ON "plan_comments" USING btree ("ticket_id") WHERE "plan_comments"."sent" is null;--> statement-breakpoint
CREATE INDEX "plan_comments_artifact_id_idx" ON "plan_comments" USING btree ("artifact_id");--> statement-breakpoint
CREATE INDEX "plan_comments_sent_gate_id_idx" ON "plan_comments" USING btree ("sent_gate_id");