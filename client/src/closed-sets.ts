export const BRANCH_ORIGINS = [
  "main",
  "branch",
  "backup",
  "import",
  "replaced",
] as const;
export type BranchOrigin = (typeof BRANCH_ORIGINS)[number];

export const BRANCH_STATES = ["creating", "ready", "failed"] as const;
export type BranchState = (typeof BRANCH_STATES)[number];

export const BACKUP_STATES = ["creating", "ready", "failed"] as const;
export type BackupState = (typeof BACKUP_STATES)[number];

export const PROPOSAL_STATES = ["open", "applied", "discarded"] as const;
export type ProposalState = (typeof PROPOSAL_STATES)[number];

export const OPERATION_STATES = ["running", "succeeded", "failed"] as const;
export type OperationState = (typeof OPERATION_STATES)[number];

export const OPERATION_KINDS = [
  "create_branch",
  "delete_branch",
  "promote_branch",
  "apply_migration",
  "create_backup",
  "delete_backup",
  "restore_backup",
  "import_database",
] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

export const EXPORT_FORMATS = ["sql", "custom"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** How an import checks the source: `verify` its certificate and name, `encrypt` without checking, or `off`. */
export const IMPORT_TLS_MODES = ["verify", "encrypt", "off"] as const;
export type ImportTlsMode = (typeof IMPORT_TLS_MODES)[number];

export const SCHEMA_CHANGES = ["added", "removed", "changed"] as const;
export type SchemaChange = (typeof SCHEMA_CHANGES)[number];

export const SCHEMA_OBJECT_KINDS = [
  "schema",
  "extension",
  "type",
  "sequence",
  "table",
  "column",
  "constraint",
  "index",
  "view",
  "materialized_view",
  "function",
  "trigger",
  "rule",
  "policy",
  "grant",
] as const;
export type SchemaObjectKind = (typeof SCHEMA_OBJECT_KINDS)[number];

/** What asks for `confirm: true`. Read from the statements' words, or from what a trial run changed. */
export const WARNING_CODES = [
  "removes_rows",
  "changes_all_rows",
  "runs_code",
  "drops_object",
  "removes_table",
  "removes_column",
  "changes_column_type",
  "changes_access",
  "changes_server",
  "check_failed",
] as const;
export type WarningCode = (typeof WARNING_CODES)[number];
