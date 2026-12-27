CREATE SCHEMA "motoko";
--> statement-breakpoint
CREATE TABLE "motoko"."conversations" (
	"scope_id" bigint,
	"id" bigint,
	"owner_conversation_id" bigint,
	"owner_task_id" bigint,
	"parent_conversation_id" bigint,
	"parent_at" bigint,
	"record" text NOT NULL,
	CONSTRAINT "conversations_pkey" PRIMARY KEY("scope_id","id")
);
--> statement-breakpoint
CREATE TABLE "motoko"."document_revisions" (
	"scope_id" bigint,
	"document_id" bigint,
	"seq" bigint,
	"kind" text NOT NULL,
	"version" bigint NOT NULL,
	"content" text NOT NULL,
	CONSTRAINT "document_revisions_pkey" PRIMARY KEY("scope_id","document_id","seq"),
	CONSTRAINT "document_revisions_kind" CHECK ("kind" IN ('base', 'delta'))
);
--> statement-breakpoint
CREATE TABLE "motoko"."documents" (
	"scope_id" bigint,
	"id" bigint,
	"kind" text COLLATE "C" NOT NULL,
	"family" smallint NOT NULL,
	"key_value" text COLLATE "C" NOT NULL,
	"scope_kind" text NOT NULL,
	"owner_id" bigint NOT NULL,
	"created_at" bigint NOT NULL,
	"retired_at" bigint,
	"record" text NOT NULL,
	CONSTRAINT "documents_pkey" PRIMARY KEY("scope_id","id"),
	CONSTRAINT "documents_family" CHECK ("family" IN (0, 1)),
	CONSTRAINT "documents_scope_kind" CHECK ("scope_kind" IN ('session', 'conversation', 'task'))
);
--> statement-breakpoint
CREATE TABLE "motoko"."durable_entries" (
	"session" bigint,
	"seq" bigint,
	"entry" text NOT NULL,
	CONSTRAINT "durable_entries_pkey" PRIMARY KEY("session","seq")
);
--> statement-breakpoint
CREATE TABLE "motoko"."durable_sessions" (
	"position" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "motoko"."durable_sessions_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"scope_kind" text COLLATE "C" NOT NULL,
	"scope_name" text COLLATE "C" NOT NULL,
	"scope_key" text COLLATE "C" NOT NULL,
	"id" text COLLATE "C" NOT NULL,
	"request_id" text COLLATE "C",
	"request_hash" text COLLATE "C",
	"version" bigint NOT NULL,
	"doc" text NOT NULL,
	"import_claim" boolean,
	CONSTRAINT "durable_sessions_id" UNIQUE("scope_key","id"),
	CONSTRAINT "durable_sessions_request" UNIQUE("scope_key","request_hash"),
	CONSTRAINT "durable_sessions_import" UNIQUE("scope_key","import_claim")
);
--> statement-breakpoint
CREATE TABLE "motoko"."entries" (
	"scope_id" bigint,
	"id" bigint,
	"conversation_id" bigint NOT NULL,
	"head" bigint,
	"commit_seq" bigint NOT NULL,
	"record" text NOT NULL,
	CONSTRAINT "entries_pkey" PRIMARY KEY("scope_id","id")
);
--> statement-breakpoint
CREATE TABLE "motoko"."record_ids" (
	"scope_id" bigint,
	"id" bigint,
	"record_type" text NOT NULL,
	CONSTRAINT "record_ids_pkey" PRIMARY KEY("scope_id","id"),
	CONSTRAINT "record_ids_record_type" CHECK ("record_type" IN ('conversation', 'entry', 'task', 'submission', 'document'))
);
--> statement-breakpoint
CREATE TABLE "motoko"."scopes" (
	"scope_id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "motoko"."scopes_scope_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"kind" text COLLATE "C" NOT NULL,
	"name" text COLLATE "C" NOT NULL,
	"next_id" bigint DEFAULT 2 NOT NULL,
	"next_seq" bigint DEFAULT 1 NOT NULL,
	"lease_token" bigint DEFAULT 0 NOT NULL,
	"lease_holder" text,
	"lease_expires_at" timestamp with time zone,
	"wake_active" boolean DEFAULT false NOT NULL,
	"wake_at" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scopes_kind_name" UNIQUE("kind","name")
);
--> statement-breakpoint
CREATE TABLE "motoko"."submissions" (
	"scope_id" bigint,
	"id" bigint,
	"conversation_id" bigint NOT NULL,
	"request_id" text COLLATE "C",
	"status" text NOT NULL,
	"record" text NOT NULL,
	CONSTRAINT "submissions_pkey" PRIMARY KEY("scope_id","id"),
	CONSTRAINT "submissions_status" CHECK ("status" IN ('queued', 'placed', 'done', 'unanswered'))
);
--> statement-breakpoint
CREATE TABLE "motoko"."tasks" (
	"scope_id" bigint,
	"id" bigint,
	"conversation_id" bigint NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"status" text NOT NULL,
	"abort_requested" boolean NOT NULL,
	"background" boolean NOT NULL,
	"record" text NOT NULL,
	CONSTRAINT "tasks_pkey" PRIMARY KEY("scope_id","id"),
	CONSTRAINT "tasks_status" CHECK ("status" IN ('pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal'))
);
--> statement-breakpoint
CREATE INDEX "conversations_by_owner_conversation" ON "motoko"."conversations" ("scope_id","owner_conversation_id","id");--> statement-breakpoint
CREATE INDEX "conversations_by_owner_task" ON "motoko"."conversations" ("scope_id","owner_task_id","id");--> statement-breakpoint
CREATE INDEX "document_revisions_by_kind" ON "motoko"."document_revisions" ("scope_id","document_id","kind","seq" DESC);--> statement-breakpoint
CREATE INDEX "documents_by_address" ON "motoko"."documents" ("scope_id","kind","scope_kind","owner_id","family","key_value","created_at" DESC);--> statement-breakpoint
CREATE INDEX "documents_by_scope" ON "motoko"."documents" ("scope_id","scope_kind","owner_id","id");--> statement-breakpoint
CREATE INDEX "documents_by_scope_kind" ON "motoko"."documents" ("scope_id","scope_kind","owner_id","kind","id");--> statement-breakpoint
CREATE INDEX "entries_by_conversation" ON "motoko"."entries" ("scope_id","conversation_id","id");--> statement-breakpoint
CREATE INDEX "entry_heads_by_conversation" ON "motoko"."entries" ("scope_id","conversation_id","id") WHERE "head" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "scopes_unfinished" ON "motoko"."scopes" ("scope_id") WHERE "wake_active" OR "wake_at" IS NOT NULL OR "lease_holder" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "submissions_by_request" ON "motoko"."submissions" ("scope_id","conversation_id","request_id");--> statement-breakpoint
CREATE INDEX "submissions_by_conversation" ON "motoko"."submissions" ("scope_id","conversation_id","id");--> statement-breakpoint
CREATE INDEX "submissions_by_status" ON "motoko"."submissions" ("scope_id","status","id");--> statement-breakpoint
CREATE INDEX "tasks_by_status" ON "motoko"."tasks" ("scope_id","status","id");--> statement-breakpoint
CREATE INDEX "tasks_by_conversation" ON "motoko"."tasks" ("scope_id","conversation_id","id");--> statement-breakpoint
CREATE INDEX "tasks_by_kind" ON "motoko"."tasks" ("scope_id","kind","id");--> statement-breakpoint
CREATE INDEX "tasks_by_abort_requested" ON "motoko"."tasks" ("scope_id","abort_requested","id");--> statement-breakpoint
CREATE INDEX "tasks_by_background" ON "motoko"."tasks" ("scope_id","background","id");--> statement-breakpoint
ALTER TABLE "motoko"."conversations" ADD CONSTRAINT "conversations_scope_id_scopes_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "motoko"."scopes"("scope_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "motoko"."document_revisions" ADD CONSTRAINT "document_revisions_scope_id_scopes_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "motoko"."scopes"("scope_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "motoko"."documents" ADD CONSTRAINT "documents_scope_id_scopes_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "motoko"."scopes"("scope_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "motoko"."durable_entries" ADD CONSTRAINT "durable_entries_session_durable_sessions_position_fkey" FOREIGN KEY ("session") REFERENCES "motoko"."durable_sessions"("position") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "motoko"."entries" ADD CONSTRAINT "entries_scope_id_scopes_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "motoko"."scopes"("scope_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "motoko"."record_ids" ADD CONSTRAINT "record_ids_scope_id_scopes_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "motoko"."scopes"("scope_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "motoko"."submissions" ADD CONSTRAINT "submissions_scope_id_scopes_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "motoko"."scopes"("scope_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "motoko"."tasks" ADD CONSTRAINT "tasks_scope_id_scopes_scope_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "motoko"."scopes"("scope_id") ON DELETE CASCADE;