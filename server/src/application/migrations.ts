import { createHash } from "node:crypto";
import type {
  ApplyInput,
  Migration,
  MigrationInput,
  Operation,
  Page,
  Proposal,
  SchemaDifference,
} from "../../../client/src/types";
import { readSchema } from "../adapters/catalogue";
import {
  headOf,
  lockLedger,
  mergedThrough,
  migrationPage,
  migrationsAfter,
  record,
  versionOfProposal,
} from "../adapters/migration-ledger";
import type { OwnerSession, OwnerSessions } from "../adapters/owner-sessions";
import { statementFailure } from "../adapters/postgres-failure";
import { schemaFingerprint } from "../adapters/schema-fingerprint";
import { type AllowedReach, refuseServerReach } from "../adapters/server-reach";
import type { NewProposal, Store } from "../adapters/store";
import {
  type StoredBranch,
  type StoredProposal,
  shownProposal,
} from "../adapters/store-rows";
import { SQL_LIMITS } from "../constants";
import { AppError, type ErrorCode, found } from "../errors";
import { heldBranch, parentOf, readyBranch } from "./branches";
import { requireAgreement } from "./confirmation";
import type { ManagedDatabases } from "./managed-databases";
import type { Operations } from "./operations";
import { byId, differencesOf, differenceWarnings } from "./schema-diff";
import { type Statement, statementsOf } from "./sql-text";
import { migrationWarnings, refuseTransactionControl } from "./statement-rules";

export interface MigrationsDeps {
  readonly store: Store;
  readonly databases: ManagedDatabases;
  readonly sessions: OwnerSessions;
  readonly operations: Operations;
  readonly newId: () => string;
  readonly statementTimeoutMs: number;
  readonly migrationTimeoutMs: number;
  readonly lockTimeoutMs: number;
  readonly reach: AllowedReach;
}

interface Source {
  readonly branch: StoredBranch;
  readonly version: number;
}

interface Trial {
  readonly changes: readonly SchemaDifference[];
  readonly error: string | null;
}

const MAX_TRIALS = 3;
/** Under the time a request may stay open. */
const TRIAL_TIMEOUT_MS = 180_000;

const checksumOf = (sql: string) =>
  createHash("sha256").update(sql).digest("hex");

/** The transaction's own number. Its name is written in full: the script may have changed what a short one means. */
const TRANSACTION_ID =
  "select pg_catalog.pg_current_xact_id()::pg_catalog.text";
const APP_PATH =
  "select pg_catalog.set_config('search_path', 'public, pg_temp', true)";

const CURRENT_PATH = "select pg_catalog.current_setting('search_path')";
const SET_PATH = "select pg_catalog.set_config('search_path', $1, true)";
const SYSTEM_PATH =
  "select pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)";

async function transactionId(session: OwnerSession): Promise<unknown> {
  const { rows } = await session.one(TRANSACTION_ID);
  return rows[0]?.[0];
}

/** The script may have set a path of its own, which its next statement needs back. */
async function onSystemPath(
  session: OwnerSession,
  work: () => Promise<void>,
): Promise<void> {
  const { rows } = await session.one(CURRENT_PATH);
  await session.one(SYSTEM_PATH);
  await work();
  await session.one(SET_PATH, [rows[0]?.[0]]);
}

/** Runs the script as the caller would, and stops as soon as the transaction is not the one it began in. */
async function runScript(
  session: OwnerSession,
  statements: readonly Statement[],
  reach: AllowedReach,
): Promise<void> {
  await session.one(APP_PATH);
  const started = await transactionId(session);
  for (const [index, { text }] of statements.entries()) {
    const place = `Statement ${index + 1}: `;
    await session.one(text).catch((error) => {
      throw statementFailure(error, place);
    });
    if ((await transactionId(session)) !== started) {
      throw new AppError("statement_not_allowed", {
        detail: `${place}it ended the transaction the script runs in.`,
      });
    }
    await onSystemPath(session, () => refuseServerReach(session, reach));
  }
}

/** Runs the script, lets it fail where a commit would, and reads the schema it leaves. */
async function schemaAfter(
  session: OwnerSession,
  statements: readonly Statement[],
  reach: AllowedReach,
) {
  await runScript(session, statements, reach);
  await session.one("set constraints all immediate").catch((error) => {
    throw statementFailure(error);
  });
  await session.one(SYSTEM_PATH);
  return readSchema(session);
}

function readScript(sql: string): readonly Statement[] {
  const statements = statementsOf(sql);
  if (statements.length === 0) {
    throw new AppError("invalid_request", {
      param: "sql",
      detail: "The script holds no statement.",
    });
  }
  statements.forEach(refuseTransactionControl);
  return statements;
}

/** The branch's own migrations as one script, each under its name. */
function mergedScript(migrations: readonly Migration[]): string {
  const script = migrations
    .map(({ version, name, sql }) => {
      const statements = statementsOf(sql).map(({ text }) => `${text}\n;`);
      const title = name.replace(/\s+/g, " ");
      return `-- ${version}: ${title}\n${statements.join("\n")}`;
    })
    .join("\n\n");
  if (script.length <= SQL_LIMITS.scriptLength) return script;
  throw new AppError("invalid_request", {
    detail: "The branch's migrations are too long to merge as one script.",
  });
}

/** A migration can still be proposed then, such as the one that takes the cause away. */
const NOT_COPIED: ReadonlySet<ErrorCode> = new Set([
  "copy_failed",
  "excluded_schema_needed",
]);

function createTrials(deps: MigrationsDeps) {
  const { databases, sessions, statementTimeoutMs } = deps;
  const readOnly = {
    path: "system",
    isReadOnly: true,
    statementTimeoutMs,
  } as const;

  async function onScratch(
    scratch: string,
    statements: readonly Statement[],
  ): Promise<Trial> {
    const before = await sessions.transaction(scratch, readOnly, readSchema);
    try {
      const after = await sessions.transaction(
        scratch,
        { path: "system", statementTimeoutMs, isUndone: true },
        (session) => schemaAfter(session, statements, deps.reach),
      );
      return { changes: differencesOf(before, after, byId), error: null };
    } catch (error) {
      const failure = statementFailure(error);
      if (!(failure instanceof AppError)) throw error;
      return { changes: [], error: failure.message };
    }
  }

  let running = 0;

  /** Runs the script on an empty copy of the schema and undoes it: it locks nothing in the branch, and roles and other databases, which a copy shares with the branch, stay as they were. */
  return async function tryOut(
    branch: StoredBranch,
    statements: readonly Statement[],
  ): Promise<Trial> {
    if (running >= MAX_TRIALS) throw new AppError("too_many_requests");
    running += 1;
    const signal = AbortSignal.timeout(TRIAL_TIMEOUT_MS);
    try {
      return await databases.withScratch(branch.database, signal, (scratch) =>
        onScratch(scratch, statements),
      );
    } catch (error) {
      const isUncopied =
        error instanceof AppError && NOT_COPIED.has(error.code);
      if (!isUncopied) throw error;
      return {
        changes: [],
        error: `The schema could not be copied to try it out. ${error.message}`,
      };
    } finally {
      running -= 1;
    }
  };
}

function warningsOf(statements: readonly Statement[], trial: Trial) {
  const failed =
    trial.error === null
      ? []
      : [
          {
            code: "check_failed",
            detail: "The trial run failed, so the changes are not known.",
            statement: null,
          } as const,
        ];
  return [
    ...failed,
    ...migrationWarnings(statements),
    ...differenceWarnings(trial.changes),
  ];
}

function refuseChangedSchema(
  { baseFingerprint }: StoredProposal,
  fingerprint: string,
): void {
  if (fingerprint === baseFingerprint) return;
  throw new AppError("proposal_outdated", {
    detail:
      "The branch's schema was changed without a migration since this proposal was checked. Propose it again.",
  });
}

export function createMigrations(deps: MigrationsDeps) {
  const { store, sessions, operations, newId, statementTimeoutMs } = deps;
  const tryOut = createTrials(deps);
  const readOnly = {
    path: "system",
    isReadOnly: true,
    statementTimeoutMs,
  } as const;

  async function propose(
    branch: StoredBranch,
    { name, sql }: MigrationInput,
    source: Source | null,
  ): Promise<Proposal> {
    const statements = readScript(sql);
    const base = await sessions.transaction(
      branch.database,
      { ...readOnly, isSnapshot: true },
      async (session) => {
        await refuseServerReach(session, deps.reach);
        return {
          version: await headOf(session),
          fingerprint: await schemaFingerprint(session),
        };
      },
    );
    const trial = await tryOut(branch, statements);
    const proposal: NewProposal = {
      id: newId(),
      branchId: branch.id,
      name,
      sql,
      checksum: checksumOf(sql),
      base_version: base.version,
      baseFingerprint: base.fingerprint,
      sourceBranchId: source?.branch.id ?? null,
      source_branch: source?.branch.name ?? null,
      source_version: source?.version ?? null,
      changes: trial.changes,
      warnings: warningsOf(statements, trial),
      check_error: trial.error,
    };
    await store.addProposal(proposal);
    return shownProposal(
      found(await store.proposal(proposal.id), "proposal_not_found"),
    );
  }

  /** Applied and recorded in one transaction of the branch's own database. */
  async function carryOut(
    database: string,
    proposal: StoredProposal,
  ): Promise<number> {
    const settings = {
      path: "system",
      statementTimeoutMs: deps.migrationTimeoutMs,
      lockTimeoutMs: deps.lockTimeoutMs,
    } as const;
    return sessions
      .transaction(database, settings, async (session) => {
        const head = await lockLedger(session);
        const earlier = await versionOfProposal(session, proposal.id);
        if (earlier !== null) return earlier;
        if (head !== proposal.base_version) {
          throw new AppError("proposal_outdated");
        }
        refuseChangedSchema(proposal, await schemaFingerprint(session));
        await refuseServerReach(session, deps.reach);
        const version = head + 1;
        await record(session, version, {
          name: proposal.name,
          sql: proposal.sql,
          checksum: proposal.checksum,
          proposalId: proposal.id,
          sourceBranchId: proposal.sourceBranchId,
          sourceVersion: proposal.source_version,
        });
        await runScript(session, readScript(proposal.sql), deps.reach);
        /** Another session does not see this one's changes yet, only what others committed while the script ran. */
        const committed = await sessions.transaction(
          database,
          readOnly,
          schemaFingerprint,
        );
        refuseChangedSchema(proposal, committed);
        return version;
      })
      .catch((error) => {
        throw statementFailure(error);
      });
  }

  async function apply(id: string, input: ApplyInput): Promise<Operation> {
    const proposal = found(await store.proposal(id), "proposal_not_found");
    if (proposal.state !== "open") throw new AppError("proposal_not_open");
    if (input.checksum !== proposal.checksum) {
      throw new AppError("checksum_mismatch", { param: "checksum" });
    }
    requireAgreement(input.confirm, proposal.warnings);
    const branch = await readyBranch(store, proposal.branch);
    return operations.start(
      {
        kind: "apply_migration",
        branch: branch.name,
        backupId: null,
        proposalId: id,
        reads: [],
        writes: [branch.id],
      },
      async ({ stillHeld }) => {
        const now = found(await store.proposal(id), "proposal_not_found");
        if (now.state !== "open") throw new AppError("proposal_not_open");
        const place = await heldBranch(store, branch);
        await stillHeld();
        await store.markApplied(id, await carryOut(place.database, now));
      },
    );
  }

  return {
    async propose(name: string, input: MigrationInput): Promise<Proposal> {
      return propose(await readyBranch(store, name), input, null);
    },

    /** Proposes on the parent what the branch has applied since it was made or last merged. */
    async merge(name: string, title: string | undefined): Promise<Proposal> {
      const branch = await readyBranch(store, name);
      const parent = await parentOf(store, branch);
      const merged = await sessions.transaction(
        parent.database,
        readOnly,
        (session) => mergedThrough(session, branch.id),
      );
      const migrations = await sessions.transaction(
        branch.database,
        readOnly,
        (session) =>
          migrationsAfter(session, Math.max(branch.fork_version, merged)),
      );
      const last = migrations.at(-1);
      if (last === undefined) throw new AppError("nothing_to_merge");
      return propose(
        parent,
        { name: title ?? `merge ${name}`, sql: mergedScript(migrations) },
        { branch, version: last.version },
      );
    },

    apply,

    async proposal(id: string): Promise<Proposal> {
      return shownProposal(
        found(await store.proposal(id), "proposal_not_found"),
      );
    },

    async discard(id: string): Promise<void> {
      found(await store.proposal(id), "proposal_not_found");
      if (!(await store.discard(id))) throw new AppError("proposal_not_open");
    },

    /** Newest first. The cursor is the last version shown. */
    async history(
      name: string,
      {
        limit,
        after,
      }: { readonly limit: number; readonly after: string | null },
    ): Promise<Page<Migration>> {
      const branch = await readyBranch(store, name);
      const rows = await sessions.transaction(
        branch.database,
        readOnly,
        (session) =>
          migrationPage(
            session,
            after === null ? null : Number(after),
            limit + 1,
          ),
      );
      const data = rows.slice(0, limit);
      const last = data.at(-1);
      const hasMore = rows.length > limit && last !== undefined;
      return { data, next_cursor: hasMore ? String(last.version) : null };
    },
  };
}

export type Migrations = ReturnType<typeof createMigrations>;
