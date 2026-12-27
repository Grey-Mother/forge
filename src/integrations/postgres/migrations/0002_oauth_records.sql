CREATE TABLE "oauth_records" (
	"kind" text NOT NULL,
	"hash" text NOT NULL,
	"connection_id" uuid,
	"user_id" uuid,
	"name" text,
	"data" jsonb NOT NULL,
	"consumed" bigint,
	"last_used" bigint,
	"expires" bigint NOT NULL,
	"created" bigint NOT NULL,
	CONSTRAINT "oauth_records_kind_hash_pk" PRIMARY KEY("kind","hash")
);
--> statement-breakpoint
ALTER TABLE "oauth_records" ADD CONSTRAINT "oauth_records_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "oauth_records_connection_id_kind_idx" ON "oauth_records" USING btree ("connection_id","kind");--> statement-breakpoint
CREATE INDEX "oauth_records_user_id_idx" ON "oauth_records" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "oauth_records_expires_idx" ON "oauth_records" USING btree ("expires");