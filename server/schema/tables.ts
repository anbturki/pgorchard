import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { OWN_SCHEMA } from "../src/product";

/** Not exported: the server makes the schema itself. */
const own = pgSchema(OWN_SCHEMA);

const at = (name: string) => timestamp(name, { withTimezone: true });

export const operations = own.table(
  "operations",
  {
    id: uuid("id").primaryKey(),
    kind: text("kind").notNull(),
    state: text("state").notNull(),
    /** Names as they were, so the record outlives what it names. */
    branch: text("branch"),
    backupId: uuid("backup_id"),
    proposalId: uuid("proposal_id"),
    /** The branches this operation holds: shared by readers, alone for a writer. */
    reads: uuid("reads").array().notNull(),
    writes: uuid("writes").array().notNull(),
    errorCode: text("error_code"),
    errorDetail: text("error_detail"),
    heartbeatAt: at("heartbeat_at").notNull().defaultNow(),
    createdAt: at("created_at").notNull().defaultNow(),
    finishedAt: at("finished_at"),
  },
  (table) => [
    index("operations_running")
      .on(table.heartbeatAt)
      .where(sql`${table.state} = 'running'`),
  ],
);

export const branches = own.table(
  "branches",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull().unique(),
    origin: text("origin").notNull(),
    state: text("state").notNull(),
    databaseName: text("database_name").notNull().unique(),
    parentId: uuid("parent_id"),
    forkVersion: integer("fork_version").notNull().default(0),
    data: boolean("data").notNull().default(true),
    operationId: uuid("operation_id"),
    createdAt: at("created_at").notNull().defaultNow(),
  },
  (table) => [index("branches_parent").on(table.parentId)],
);

export const proposals = own.table(
  "proposals",
  {
    id: uuid("id").primaryKey(),
    branchId: uuid("branch_id")
      .notNull()
      .references(() => branches.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    state: text("state").notNull(),
    sql: text("sql").notNull(),
    checksum: text("checksum").notNull(),
    baseVersion: integer("base_version").notNull(),
    baseFingerprint: text("base_fingerprint").notNull(),
    sourceBranchId: uuid("source_branch_id"),
    sourceBranch: text("source_branch"),
    sourceVersion: integer("source_version"),
    changes: jsonb("changes").notNull(),
    warnings: jsonb("warnings").notNull(),
    checkError: text("check_error"),
    appliedVersion: integer("applied_version"),
    createdAt: at("created_at").notNull().defaultNow(),
  },
  (table) => [index("proposals_branch").on(table.branchId, table.id)],
);

export const backups = own.table("backups", {
  id: uuid("id").primaryKey(),
  branch: text("branch").notNull(),
  state: text("state").notNull(),
  bytes: bigint("bytes", { mode: "number" }),
  sha256: text("sha256"),
  data: boolean("data").notNull(),
  operationId: uuid("operation_id"),
  createdAt: at("created_at").notNull().defaultNow(),
});
