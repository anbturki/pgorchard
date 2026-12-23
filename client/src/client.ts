import type { ExportFormat } from "./closed-sets.js";
import {
  type ClientSettings,
  createSend,
  DatabaseError,
  pathOf,
  type Send,
} from "./http.js";
import type {
  ApplyInput,
  Backup,
  Branch,
  BranchInput,
  ImportInput,
  MergeInput,
  Migration,
  MigrationInput,
  Operation,
  Page,
  PageQuery,
  PromoteInput,
  Proposal,
  RestoreInput,
  Row,
  RowChange,
  RowsRemoval,
  SchemaDifference,
  SqlInput,
  SqlResult,
  TableDetail,
  TableSummary,
} from "./types.js";

export interface WaitOptions {
  /** Default 1 second. */
  readonly everyMs?: number;
  readonly signal?: AbortSignal;
}

export interface TablePlace {
  readonly schema: string;
  readonly table: string;
}

const DEFAULT_WAIT_MS = 1_000;

const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reads and changes rows, and runs statements, on one branch. */
function branchClient({ json, nothing, answer }: Send, branch: string) {
  const rowsPath = ({ schema, table }: TablePlace) =>
    pathOf("branches", branch, "tables", schema, table, "rows");
  return {
    get: () => json<Branch>({ path: pathOf("branches", branch) }),
    /** Deletes the branch and its database. `confirm` repeats the branch's name. */
    delete: (confirm: string) =>
      json<Operation>({
        method: "DELETE",
        path: pathOf("branches", branch),
        query: { confirm },
      }),
    /** Puts the branch in the place of `main`, without what was written to `main` since the copy. */
    promote: (input: PromoteInput) =>
      json<Operation>({
        method: "POST",
        path: pathOf("branches", branch, "promote"),
        body: input,
      }),
    /** How the branch's schema differs from its parent's. */
    diff: () =>
      json<{ readonly data: readonly SchemaDifference[] }>({
        path: pathOf("branches", branch, "diff"),
      }),
    /** The migrations applied to the branch, newest first. */
    migrations: (query?: PageQuery) =>
      json<Page<Migration>>({
        path: pathOf("branches", branch, "migrations"),
        query: { ...query },
      }),
    /** Checks a migration on an empty copy of the schema and keeps it for review. */
    propose: (migration: MigrationInput) =>
      json<Proposal>({
        method: "POST",
        path: pathOf("branches", branch, "migrations"),
        body: migration,
      }),
    /** Proposes the branch's own migrations on its parent. */
    merge: (input: MergeInput = {}) =>
      json<Proposal>({
        method: "POST",
        path: pathOf("branches", branch, "merge"),
        body: input,
      }),
    sql: (input: SqlInput) =>
      json<SqlResult>({
        method: "POST",
        path: pathOf("branches", branch, "sql"),
        body: input,
      }),
    tables: () =>
      json<{ readonly data: readonly TableSummary[] }>({
        path: pathOf("branches", branch, "tables"),
      }),
    table: ({ schema, table }: TablePlace) =>
      json<TableDetail>({
        path: pathOf("branches", branch, "tables", schema, table),
      }),
    rows: (place: TablePlace, query?: PageQuery) =>
      json<Page<Row>>({ path: rowsPath(place), query: { ...query } }),
    insert: (place: TablePlace, rows: readonly Row[]) =>
      json<{ readonly data: readonly Row[] }>({
        method: "POST",
        path: rowsPath(place),
        body: { rows },
      }),
    update: (place: TablePlace, change: RowChange) =>
      json<Row>({ method: "PATCH", path: rowsPath(place), body: change }),
    deleteRows: (place: TablePlace, removal: RowsRemoval) =>
      nothing({
        method: "POST",
        path: `${rowsPath(place)}/delete`,
        body: removal,
      }),
    /** The dump as it is made. Reading it rejects when the dump fails halfway. */
    async export(
      options: { readonly format?: ExportFormat; readonly data?: boolean } = {},
    ): Promise<ReadableStream<Uint8Array>> {
      const { body } = await answer({
        path: pathOf("branches", branch, "export"),
        query: { ...options },
      });
      return body ?? new ReadableStream();
    },
  };
}

const proposalCalls = ({ json, nothing }: Send) => ({
  get: (id: string) => json<Proposal>({ path: pathOf("proposals", id) }),
  list: (query?: PageQuery & { readonly branch?: string }) =>
    json<Page<Proposal>>({ path: pathOf("proposals"), query: { ...query } }),
  apply: (id: string, input: ApplyInput) =>
    json<Operation>({
      method: "POST",
      path: pathOf("proposals", id, "apply"),
      body: input,
    }),
  discard: (id: string) =>
    nothing({ method: "POST", path: pathOf("proposals", id, "discard") }),
});

const backupCalls = ({ json, answer }: Send) => ({
  create: (branch: string) =>
    json<Operation>({
      method: "POST",
      path: pathOf("backups"),
      body: { branch },
    }),
  get: (id: string) => json<Backup>({ path: pathOf("backups", id) }),
  list: (query?: PageQuery) =>
    json<Page<Backup>>({ path: pathOf("backups"), query: { ...query } }),
  /** Restores into a new branch; nothing that exists is changed. */
  restore: (id: string, input: RestoreInput) =>
    json<Operation>({
      method: "POST",
      path: pathOf("backups", id, "restore"),
      body: input,
    }),
  /** `confirm` repeats the backup's id. */
  delete: (id: string, confirm: string) =>
    json<Operation>({
      method: "DELETE",
      path: pathOf("backups", id),
      query: { confirm },
    }),
  /** The file, for `pg_restore`. */
  async file(id: string): Promise<ReadableStream<Uint8Array>> {
    const { body } = await answer({ path: pathOf("backups", id, "file") });
    return body ?? new ReadableStream();
  },
});

/** Keep the key on your servers: the admin key can do anything to the database. */
export function createDatabaseClient(settings: ClientSettings) {
  const send = createSend(settings);
  const { json } = send;
  const operation = (id: string) =>
    json<Operation>({ path: pathOf("operations", id) });

  return {
    branch: (name: string) => branchClient(send, name),
    branches: {
      create: (input: BranchInput) =>
        json<Operation>({
          method: "POST",
          path: pathOf("branches"),
          body: input,
        }),
      list: (query?: PageQuery) =>
        json<Page<Branch>>({ path: pathOf("branches"), query: { ...query } }),
    },
    proposals: proposalCalls(send),
    backups: backupCalls(send),
    /** Copies another server's database into a new branch. */
    import: (input: ImportInput) =>
      json<Operation>({
        method: "POST",
        path: pathOf("imports"),
        body: input,
      }),
    operations: {
      get: operation,
      list: (query?: PageQuery) =>
        json<Page<Operation>>({
          path: pathOf("operations"),
          query: { ...query },
        }),
      /** Asks until the operation has ended. Rejects with a `DatabaseError` when it failed. */
      async wait(
        { id }: Pick<Operation, "id">,
        { everyMs = DEFAULT_WAIT_MS, signal }: WaitOptions = {},
      ): Promise<Operation> {
        for (;;) {
          signal?.throwIfAborted();
          const now = await operation(id);
          if (now.error !== null) throw new DatabaseError(now.error);
          if (now.state === "succeeded") return now;
          await pause(everyMs);
        }
      },
    },
  };
}

export type DatabaseClient = ReturnType<typeof createDatabaseClient>;
