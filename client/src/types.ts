import type {
  BackupState,
  BranchOrigin,
  BranchState,
  ImportTlsMode,
  OperationKind,
  OperationState,
  ProposalState,
  SchemaChange,
  SchemaObjectKind,
  WarningCode,
} from "./closed-sets.js";
import type { ErrorCode } from "./error-codes.js";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface Page<T> {
  readonly data: readonly T[];
  /** `null` only on the last page. */
  readonly next_cursor: string | null;
}

export interface PageQuery {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface Branch {
  readonly id: string;
  readonly name: string;
  readonly origin: BranchOrigin;
  readonly state: BranchState;
  /** The Postgres database to connect to, on the same server and with the same logins as `main`. */
  readonly database: string;
  readonly parent: string | null;
  /** The parent's migration version this branch was copied at. */
  readonly fork_version: number;
  /** `false` when it was made without the rows, or from a branch that was. */
  readonly data: boolean;
  readonly created_at: string;
}

export interface BranchInput {
  readonly name: string;
  /** Default `main`. */
  readonly parent?: string;
  /** `false` copies the schema without the rows. Default `true`. */
  readonly data?: boolean;
}

export interface PromoteInput {
  /** Repeats the branch's name. */
  readonly confirm?: string;
  /** What `main` holds and the branch does not, such as later writes, will not be in the new `main`. */
  readonly accept_lost_writes?: boolean;
  /** Schemas of `main` that the branch does not have, or that copies leave out. Each must be named. */
  readonly accept_lost_schemas?: readonly string[];
}

export interface OperationError {
  readonly code: ErrorCode;
  readonly detail: string;
}

export interface Operation {
  readonly id: string;
  readonly kind: OperationKind;
  readonly state: OperationState;
  readonly branch: string | null;
  readonly backup_id: string | null;
  readonly proposal_id: string | null;
  readonly error: OperationError | null;
  readonly created_at: string;
  readonly finished_at: string | null;
}

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
  readonly applied_at: string;
}

export interface MigrationInput {
  readonly name: string;
  readonly sql: string;
}

export interface MergeInput {
  /** Default `merge <branch>`. */
  readonly name?: string;
}

export interface SchemaDifference {
  readonly change: SchemaChange;
  readonly kind: SchemaObjectKind;
  readonly schema: string;
  readonly table: string | null;
  readonly name: string;
  readonly before: string | null;
  readonly after: string | null;
}

export interface Warning {
  readonly code: WarningCode;
  readonly detail: string;
  /** The statement's place in the script, from 1; `null` when it concerns the whole. */
  readonly statement: number | null;
}

export interface Proposal {
  readonly id: string;
  readonly branch: string;
  readonly name: string;
  readonly state: ProposalState;
  readonly sql: string;
  readonly checksum: string;
  /** The branch's version this was written for. Once it moves on, the proposal cannot be applied. */
  readonly base_version: number;
  /** The branch this merges, or `null` for a migration written by hand. */
  readonly source_branch: string | null;
  readonly source_version: number | null;
  /** What a trial run on an empty copy of the schema changed. */
  readonly changes: readonly SchemaDifference[];
  readonly warnings: readonly Warning[];
  /** Why the trial run failed, or `null`. */
  readonly check_error: string | null;
  readonly applied_version: number | null;
  readonly created_at: string;
}

export interface ApplyInput {
  /** The proposal's checksum, so what was reviewed is what runs. */
  readonly checksum: string;
  /** Needed when the proposal has warnings. */
  readonly confirm?: boolean;
}

export interface SqlInput {
  readonly sql: string;
  readonly params?: readonly JsonValue[];
  /** Without it the statement runs in a read-only transaction. */
  readonly write?: boolean;
  /** Needed for a statement that removes rows, changes all of them or runs code. */
  readonly confirm?: boolean;
  readonly max_rows?: number;
}

export interface SqlResult {
  readonly columns: readonly { readonly name: string; readonly type: string }[];
  readonly rows: readonly (readonly JsonValue[])[];
  /** Rows the statement changed, or `null` for one that only reads. */
  readonly affected_rows: number | null;
  /** Whether rows were left out to keep the answer small. */
  readonly truncated: boolean;
}

export interface TableSummary {
  readonly schema: string;
  readonly name: string;
  readonly kind: "table" | "view" | "materialized_view";
  readonly row_level_security: boolean;
  /** Postgres's own estimate; `null` before the table was first analyzed. */
  readonly estimated_rows: number | null;
}

export interface ColumnDetail {
  readonly name: string;
  readonly type: string;
  readonly nullable: boolean;
  readonly default: string | null;
  readonly generated: boolean;
}

export interface NamedDefinition {
  readonly name: string;
  readonly definition: string;
}

export interface TableDetail extends TableSummary {
  readonly columns: readonly ColumnDetail[];
  readonly primary_key: readonly string[];
  readonly constraints: readonly NamedDefinition[];
  readonly indexes: readonly NamedDefinition[];
  readonly policies: readonly NamedDefinition[];
}

export type Row = { readonly [column: string]: JsonValue };

export interface RowChange {
  readonly key: Row;
  readonly values: Row;
}

export interface RowsRemoval {
  readonly keys: readonly Row[];
  readonly confirm: true;
}

export interface Backup {
  readonly id: string;
  readonly branch: string;
  readonly state: BackupState;
  readonly bytes: number | null;
  readonly sha256: string | null;
  /** That of the branch. */
  readonly data: boolean;
  readonly created_at: string;
}

export interface RestoreInput {
  /** The new branch the backup is restored into. */
  readonly name: string;
  /** `false` leaves out grants, for a server without the same roles. Default `true`. */
  readonly permissions?: boolean;
}

export interface ImportInput {
  /** The new branch the database is copied into. */
  readonly name: string;
  /** `postgres://user:password@host:port/database`, without a query. It is used once and not kept. */
  readonly source_url: string;
  readonly tls?: ImportTlsMode;
  /** Copy only these schemas. Default: all. */
  readonly schemas?: readonly string[];
}

export interface Problem {
  readonly status: number;
  readonly code: ErrorCode;
  readonly detail: string;
  readonly param?: string;
}
