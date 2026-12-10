CREATE TABLE "artifacts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"name" varchar(300) NOT NULL,
	"url" varchar(512) NOT NULL,
	"user_id" text NOT NULL,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL,
	CONSTRAINT "artifacts_url_unique" UNIQUE("url")
);
