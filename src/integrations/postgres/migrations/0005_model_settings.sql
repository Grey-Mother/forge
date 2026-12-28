CREATE TABLE "model_settings" (
	"agent" text PRIMARY KEY NOT NULL,
	"model" text,
	"effort" text,
	"modified" bigint NOT NULL,
	"modified_by" text NOT NULL
);
