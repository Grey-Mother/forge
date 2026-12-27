-- NOTE: a lock wait fails the deploy's migration instead of hanging it; it lasts the migrator's whole transaction
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "ai_credentials" (
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"secret" text NOT NULL,
	"created" bigint NOT NULL,
	"problem" text,
	"last_failed" bigint,
	CONSTRAINT "ai_credentials_user_id_provider_pk" PRIMARY KEY("user_id","provider")
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "paid_by" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "fallback_reason" text;--> statement-breakpoint
ALTER TABLE "ai_credentials" ADD CONSTRAINT "ai_credentials_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;