import type {
  Row,
  RowChange,
  SqlInput,
  SqlResult,
  TableDetail,
  TableSummary,
} from "../../../client/src/types";
import { listTables, readTable, type TableName } from "../adapters/catalogue";
import type { OwnerSession, OwnerSessions } from "../adapters/owner-sessions";
import { statementFailure } from "../adapters/postgres-failure";
import { type AllowedReach, refuseServerReach } from "../adapters/server-reach";
import { runStatement } from "../adapters/statement-runner";
import type { Store } from "../adapters/store";
import {
  deleteRows,
  insertRows,
  type RowPage,
  type RowPosition,
  readRowPage,
  type Table,
  updateRow,
} from "../adapters/table-rows";
import { SQL_LIMITS } from "../constants";
import { AppError, found } from "../errors";
import { readyBranch } from "./branches";
import { requireAgreement } from "./confirmation";
import { statementsOf } from "./sql-text";
import {
  refuseSchemaChange,
  refuseTransactionControl,
  rowStatementWarnings,
} from "./statement-rules";

export interface RowsDeps {
  readonly store: Store;
  readonly sessions: OwnerSessions;
  readonly statementTimeoutMs: number;
  readonly lockTimeoutMs: number;
  readonly maxSessions: number;
  readonly reach: AllowedReach;
}

function onlyStatement(sql: string) {
  const [statement, ...others] = statementsOf(sql);
  if (statement !== undefined && others.length === 0) return statement;
  throw new AppError("invalid_request", {
    param: "sql",
    detail: "`sql` must hold one statement.",
  });
}

/** Rows and single statements, each call in a session of its own. */
export function createRows(deps: RowsDeps) {
  const { store, sessions, statementTimeoutMs, lockTimeoutMs } = deps;
  let open = 0;

  async function inSession<T>(
    branchName: string,
    path: "system" | "app",
    isReadOnly: boolean,
    work: (session: OwnerSession) => Promise<T>,
  ): Promise<T> {
    if (open >= deps.maxSessions) throw new AppError("too_many_requests");
    open += 1;
    try {
      const { database } = await readyBranch(store, branchName);
      return await sessions.transaction(
        database,
        { path, isReadOnly, statementTimeoutMs, lockTimeoutMs },
        work,
      );
    } catch (error) {
      throw statementFailure(error);
    } finally {
      open -= 1;
    }
  }

  /** Read on the system path first; what follows runs on the caller's, and reading a view runs its code. */
  const tableOf = async (branch: string, name: TableName): Promise<Table> =>
    found(
      await inSession(branch, "system", true, async (session) => {
        await refuseServerReach(session, deps.reach);
        return readTable(session, name);
      }),
      "table_not_found",
    );

  return {
    async sql(branch: string, input: SqlInput): Promise<SqlResult> {
      const statement = onlyStatement(input.sql);
      refuseTransactionControl(statement);
      const isWrite = input.write ?? false;
      if (isWrite) {
        refuseSchemaChange(statement);
        requireAgreement(input.confirm, rowStatementWarnings(statement));
      }
      await inSession(branch, "system", true, (session) =>
        refuseServerReach(session, deps.reach),
      );
      return inSession(branch, "app", !isWrite, (session) =>
        runStatement(session, statement.words[0] ?? "", {
          text: statement.text,
          values: input.params ?? [],
          maxRows: input.max_rows ?? SQL_LIMITS.defaultRows,
        }),
      );
    },

    tables: (branch: string): Promise<readonly TableSummary[]> =>
      inSession(branch, "system", true, listTables),

    async table(branch: string, name: TableName): Promise<TableDetail> {
      return found(
        await inSession(branch, "system", true, (session) =>
          readTable(session, name),
        ),
        "table_not_found",
      );
    },

    async page(
      branch: string,
      name: TableName,
      limit: number,
      position: RowPosition | null,
    ): Promise<RowPage> {
      const table = await tableOf(branch, name);
      return inSession(branch, "app", true, (session) =>
        readRowPage(session, table, limit, position),
      );
    },

    async insert(
      branch: string,
      name: TableName,
      rows: readonly Row[],
    ): Promise<readonly Row[]> {
      const table = await tableOf(branch, name);
      return inSession(branch, "app", false, (session) =>
        insertRows(session, table, rows),
      );
    },

    async update(
      branch: string,
      name: TableName,
      { key, values }: RowChange,
    ): Promise<Row> {
      const table = await tableOf(branch, name);
      return inSession(branch, "app", false, (session) =>
        updateRow(session, table, key, values),
      );
    },

    async remove(
      branch: string,
      name: TableName,
      keys: readonly Row[],
    ): Promise<void> {
      const table = await tableOf(branch, name);
      await inSession(branch, "app", false, (session) =>
        deleteRows(session, table, keys),
      );
    },
  };
}

export type Rows = ReturnType<typeof createRows>;
