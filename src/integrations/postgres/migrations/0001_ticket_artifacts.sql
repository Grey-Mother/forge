CREATE TABLE "ticket_artifacts" (
	"ticket_id" uuid NOT NULL,
	"artifact_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"created" bigint NOT NULL,
	CONSTRAINT "ticket_artifacts_ticket_id_artifact_id_pk" PRIMARY KEY("ticket_id","artifact_id")
);
--> statement-breakpoint
ALTER TABLE "ticket_artifacts" ADD CONSTRAINT "ticket_artifacts_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_artifacts" ADD CONSTRAINT "ticket_artifacts_artifact_id_artifacts_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "public"."artifacts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ticket_artifacts_artifact_id_idx" ON "ticket_artifacts" USING btree ("artifact_id");