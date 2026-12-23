import type {
  Backup,
  Operation,
  OperationError,
} from "../../../client/src/types";
import type { OperationKind } from "../constants";
import { AppError } from "../errors";
import { OWN_SCHEMA } from "../product";
import type { ManagerDatabase, Query } from "./manager-database";
import type { NewBranch } from "./store";
import { OPERATION_SELECT, toOperation } from "./store-rows";

export interface OperationSubject {
  readonly kind: OperationKind;
  readonly branch: string | null;
  readonly backupId: string | null;
  readonly proposalId: string | null;
  /** Branch ids it reads; others may read them too. */
  readonly reads: readonly string[];
  /** Branch ids it changes; nobody else may use them. */
  readonly writes: readonly string[];
  /** What it makes: kept as `creating` until the operation ends. */
  readonly newBranch?: NewBranch;
  readonly newBackup?: Pick<Backup, "id" | "branch" | "data">;
}

/** A running operation says so this often, and counts as lost after missing several. */
export const HEARTBEAT_MS = 5_000;
const LOST_AFTER_SECONDS = 60;
const UNIQUE_VIOLATION = "23505";

/** One start at a time, so what it checks still holds when it writes. */
const START_LOCK = `select pg_advisory_xact_lock(hashtextextended('pgorchard.operations', 0))`;

async function refuseOverlap(
  sql: Query,
  { reads, writes }: OperationSubject,
  maxRunning: number,
): Promise<void> {
  const rows = await sql.query(
    `select (writes && ($1::uuid[] || $2::uuid[]) or reads && $2::uuid[]) as overlaps
       from "${OWN_SCHEMA}"."operations" where state = 'running'`,
    [reads, writes],
  );
  if (rows.some((row) => row.overlaps === true)) {
    throw new AppError("branch_busy");
  }
  if (rows.length >= maxRunning) throw new AppError("too_many_operations");
}

async function addSubjects(
  sql: Query,
  id: string,
  { newBranch, newBackup }: OperationSubject,
): Promise<void> {
  if (newBackup !== undefined) {
    await sql.query(
      `insert into "${OWN_SCHEMA}"."backups" (id, branch, state, data, operation_id)
       values ($1, $2, 'creating', $3, $4)`,
      [newBackup.id, newBackup.branch, newBackup.data, id],
    );
  }
  if (newBranch === undefined) return;
  await sql.query(
    `insert into "${OWN_SCHEMA}"."branches"
       (id, name, origin, state, database_name, parent_id, data, operation_id)
     values ($1, $2, $3, 'creating', $4, $5, $6, $7)`,
    [
      newBranch.id,
      newBranch.name,
      newBranch.origin,
      newBranch.database,
      newBranch.parentId,
      newBranch.data,
      id,
    ],
  );
}

const SUBJECT_TABLES = ["branches", "backups"] as const;

async function settleSubjects(
  sql: Query,
  id: string,
  state: "ready" | "failed",
): Promise<void> {
  for (const table of SUBJECT_TABLES) {
    await sql.query(
      `update "${OWN_SCHEMA}"."${table}" set state = $2
        where operation_id = $1 and state = 'creating'`,
      [id, state],
    );
  }
}

export function createOperationLog(
  database: ManagerDatabase,
  maxRunning: number,
) {
  return {
    /** Refused when another operation holds one of its branches. */
    start: (id: string, subject: OperationSubject): Promise<Operation> =>
      database
        .transaction(async (sql) => {
          await sql.query(START_LOCK);
          await refuseOverlap(sql, subject, maxRunning);
          await sql.query(
            `insert into "${OWN_SCHEMA}"."operations"
               (id, kind, state, branch, backup_id, proposal_id, reads, writes)
             values ($1, $2, 'running', $3, $4, $5, $6, $7)`,
            [
              id,
              subject.kind,
              subject.branch,
              subject.backupId,
              subject.proposalId,
              subject.reads,
              subject.writes,
            ],
          );
          await addSubjects(sql, id, subject);
          const [row] = await sql.query(`${OPERATION_SELECT} where id = $1`, [
            id,
          ]);
          return toOperation(row);
        })
        .catch((error) => {
          const isTaken =
            error instanceof Error &&
            "code" in error &&
            error.code === UNIQUE_VIOLATION;
          throw isTaken ? new AppError("branch_exists") : error;
        }),

    /** Whether it still counts as running. */
    async beat(id: string): Promise<boolean> {
      const rows = await database.query(
        `update "${OWN_SCHEMA}"."operations" set heartbeat_at = now()
          where id = $1 and state = 'running' returning id`,
        [id],
      );
      return rows.length > 0;
    },

    finish: (id: string, error: OperationError | null): Promise<void> =>
      database.transaction(async (sql) => {
        const ended = await sql.query(
          `update "${OWN_SCHEMA}"."operations"
              set state = $2, error_code = $3, error_detail = $4, finished_at = now()
            where id = $1 and state = 'running' returning id`,
          [
            id,
            error === null ? "succeeded" : "failed",
            error?.code ?? null,
            error?.detail ?? null,
          ],
        );
        if (ended.length === 0) return;
        await settleSubjects(sql, id, error === null ? "ready" : "failed");
      }),

    /** Ends operations whose server stopped without a word. Returns how many. */
    endLost: ({ code, detail }: OperationError): Promise<number> =>
      database.transaction(async (sql) => {
        const lost = await sql.query(
          `update "${OWN_SCHEMA}"."operations"
              set state = 'failed', error_code = $2, error_detail = $3, finished_at = now()
            where state = 'running' and heartbeat_at < now() - make_interval(secs => $1::float8)
            returning id`,
          [LOST_AFTER_SECONDS, code, detail],
        );
        for (const { id } of lost) {
          await settleSubjects(sql, String(id), "failed");
        }
        return lost.length;
      }),
  };
}

export type OperationLog = ReturnType<typeof createOperationLog>;
