CREATE TABLE "mcp_servers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"auth_type" text NOT NULL,
	"auth_header" text,
	"secret" text NOT NULL,
	"enabled" boolean NOT NULL,
	"all_organizations" boolean NOT NULL,
	"organizations" text[] NOT NULL,
	"stations" text[] NOT NULL,
	"token_saved" bigint NOT NULL,
	"created" bigint NOT NULL,
	"modified" bigint NOT NULL,
	CONSTRAINT "mcp_servers_name_unique" UNIQUE("name"),
	CONSTRAINT "mcp_servers_stations_check" CHECK (cardinality("mcp_servers"."stations") > 0 and "mcp_servers"."stations" <@ array['plan', 'build', 'review']::text[]),
	CONSTRAINT "mcp_servers_organizations_lower_check" CHECK ("mcp_servers"."organizations"::text = lower("mcp_servers"."organizations"::text)),
	CONSTRAINT "mcp_servers_auth_header_check" CHECK (("mcp_servers"."auth_type" = 'header') = ("mcp_servers"."auth_header" is not null))
);
