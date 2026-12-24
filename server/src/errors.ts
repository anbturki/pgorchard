import type { ErrorCode } from "../../client/src/error-codes";

export type { ErrorCode };

interface Refusal {
  readonly status: number;
  readonly detail: string;
}

const REFUSALS: Readonly<Record<ErrorCode, Refusal>> = {
  invalid_request: {
    status: 400,
    detail: "A value in this request is missing or not one it takes.",
  },
  request_too_large: {
    status: 413,
    detail: "This request is larger than the server takes.",
  },
  request_timeout: {
    status: 408,
    detail: "The body of this request did not arrive in time.",
  },
  too_many_requests: {
    status: 429,
    detail: "Too many statements are running at the same moment.",
  },
  too_many_operations: {
    status: 429,
    detail: "Too many operations are running. Try again when one ends.",
  },
  invalid_api_key: {
    status: 401,
    detail:
      "This request needs a valid key: send `Authorization: Bearer <key>`.",
  },
  admin_key_required: {
    status: 403,
    detail: "The read key cannot do this. Use the admin key.",
  },
  branch_not_found: {
    status: 404,
    detail: "There is no branch with this name.",
  },
  branch_exists: { status: 409, detail: "A branch has this name already." },
  branch_not_ready: {
    status: 409,
    detail: "This branch is still being made, or could not be made.",
  },
  branch_busy: {
    status: 409,
    detail: "Another operation is using this branch.",
  },
  branch_is_main: {
    status: 409,
    detail: "`main` can be replaced, but not deleted or promoted.",
  },
  branch_has_children: {
    status: 409,
    detail: "Other branches were made from this one. Delete them first.",
  },
  branch_has_no_parent: {
    status: 409,
    detail: "This branch was not made from another, so there is no parent.",
  },
  nothing_to_merge: {
    status: 409,
    detail: "This branch has no migration its parent does not have.",
  },
  proposal_not_found: {
    status: 404,
    detail: "There is no proposal with this id.",
  },
  proposal_not_open: {
    status: 409,
    detail: "This proposal was applied or discarded already.",
  },
  proposal_outdated: {
    status: 409,
    detail:
      "The branch has moved on since this proposal was checked. Propose it again.",
  },
  checksum_mismatch: {
    status: 409,
    detail: "`checksum` is not the checksum of this proposal.",
  },
  confirmation_required: {
    status: 409,
    detail: "This needs `confirm`.",
  },
  statement_not_allowed: {
    status: 422,
    detail: "This statement cannot run here.",
  },
  schema_change_not_allowed: {
    status: 422,
    detail:
      "Only statements on rows run here. Change the schema with a migration.",
  },
  statement_failed: { status: 422, detail: "Postgres refused the statement." },
  table_not_found: {
    status: 404,
    detail: "There is no table with this schema and name.",
  },
  table_has_no_key: {
    status: 409,
    detail:
      "This table has no primary key, so a row cannot be named. Use the SQL call.",
  },
  row_not_found: {
    status: 404,
    detail: "There is no row with this key. Nothing was changed.",
  },
  backup_not_found: {
    status: 404,
    detail: "There is no backup with this id.",
  },
  backup_not_ready: {
    status: 409,
    detail: "This backup is still being made, or could not be made.",
  },
  backup_damaged: {
    status: 409,
    detail: "The stored file is missing or is not the one that was written.",
  },
  import_address_refused: {
    status: 422,
    detail:
      "The source is not at a public address. An operator can allow it in DATABASES_IMPORT_PRIVATE_HOSTS.",
  },
  database_in_use: {
    status: 409,
    detail: "A session this server may not end is using the database.",
  },
  copy_failed: { status: 422, detail: "The database could not be copied." },
  untrusted_objects: {
    status: 422,
    detail: "Another login owns something in this database.",
  },
  excluded_schema_needed: {
    status: 422,
    detail: "Something in this database needs a schema left out of copies.",
  },
  owner_reaches_server: {
    status: 422,
    detail: "The owner of this database can reach outside it.",
  },
  interrupted: {
    status: 503,
    detail: "The server stopped before this ended.",
  },
  operation_not_found: {
    status: 404,
    detail: "There is no operation with this id.",
  },
  not_found: { status: 404, detail: "There is nothing at this path." },
  method_not_allowed: {
    status: 405,
    detail: "This path does not take this method.",
  },
  unavailable: {
    status: 503,
    detail: "The server cannot do this right now. Try again shortly.",
  },
  internal: { status: 500, detail: "Something went wrong on the server." },
};

export interface AppErrorOptions {
  /** Replaces the code's own text; must be fit for the caller to read. */
  readonly detail?: string;
  readonly param?: string;
  /** For the server's log only. */
  readonly cause?: unknown;
}

/** The one error a refusal is thrown as; anything else is answered as `internal`, its message never sent. */
export class AppError extends Error {
  readonly status: number;
  readonly param: string | undefined;

  constructor(
    readonly code: ErrorCode,
    options: AppErrorOptions = {},
  ) {
    const refusal = REFUSALS[code];
    super(options.detail ?? refusal.detail, { cause: options.cause });
    this.name = "AppError";
    this.status = refusal.status;
    this.param = options.param;
  }
}

export function found<T>(value: T | null | undefined, code: ErrorCode): T {
  if (value === null || value === undefined) throw new AppError(code);
  return value;
}
