CREATE TABLE "pgorchard"."backups" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch" text NOT NULL,
	"state" text NOT NULL,
	"bytes" bigint,
	"sha256" text,
	"data" boolean NOT NULL,
	"operation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pgorchard"."branches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"origin" text NOT NULL,
	"state" text NOT NULL,
	"database_name" text NOT NULL,
	"parent_id" uuid,
	"fork_version" integer DEFAULT 0 NOT NULL,
	"data" boolean DEFAULT true NOT NULL,
	"operation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "branches_name_unique" UNIQUE("name"),
	CONSTRAINT "branches_database_name_unique" UNIQUE("database_name")
);
--> statement-breakpoint
CREATE TABLE "pgorchard"."operations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"state" text NOT NULL,
	"branch" text,
	"backup_id" uuid,
	"proposal_id" uuid,
	"reads" uuid[] NOT NULL,
	"writes" uuid[] NOT NULL,
	"error_code" text,
	"error_detail" text,
	"heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "pgorchard"."proposals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"name" text NOT NULL,
	"state" text NOT NULL,
	"sql" text NOT NULL,
	"checksum" text NOT NULL,
	"base_version" integer NOT NULL,
	"base_fingerprint" text NOT NULL,
	"source_branch_id" uuid,
	"source_branch" text,
	"source_version" integer,
	"changes" jsonb NOT NULL,
	"warnings" jsonb NOT NULL,
	"check_error" text,
	"applied_version" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pgorchard"."proposals" ADD CONSTRAINT "proposals_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "pgorchard"."branches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "branches_parent" ON "pgorchard"."branches" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "operations_running" ON "pgorchard"."operations" USING btree ("heartbeat_at") WHERE "pgorchard"."operations"."state" = 'running';--> statement-breakpoint
CREATE INDEX "proposals_branch" ON "pgorchard"."proposals" USING btree ("branch_id","id");