CREATE TABLE "agent_runtime"."durable_entries" (
	"session" bigint,
	"seq" bigint,
	"entry" text NOT NULL,
	CONSTRAINT "durable_entries_pkey" PRIMARY KEY("session","seq")
);
--> statement-breakpoint
CREATE TABLE "agent_runtime"."durable_sessions" (
	"position" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "agent_runtime"."durable_sessions_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"scope_kind" text COLLATE "C" NOT NULL,
	"scope_name" text COLLATE "C" NOT NULL,
	"scope_key" text COLLATE "C" NOT NULL,
	"id" text COLLATE "C" NOT NULL,
	"request_id" text COLLATE "C",
	"request_hash" text COLLATE "C",
	"version" bigint NOT NULL,
	"doc" text NOT NULL,
	CONSTRAINT "durable_sessions_id" UNIQUE("scope_key","id"),
	CONSTRAINT "durable_sessions_request" UNIQUE("scope_key","request_hash")
);
--> statement-breakpoint
ALTER TABLE "agent_runtime"."durable_entries" ADD CONSTRAINT "durable_entries_session_durable_sessions_position_fkey" FOREIGN KEY ("session") REFERENCES "agent_runtime"."durable_sessions"("position") ON DELETE CASCADE;