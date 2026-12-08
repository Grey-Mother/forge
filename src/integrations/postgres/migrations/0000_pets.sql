CREATE TABLE "pets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"breed" text,
	"age" integer,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL
);
