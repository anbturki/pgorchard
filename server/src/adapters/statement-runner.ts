import type { FieldDef, QueryArrayResult } from "pg";
import type { JsonValue, SqlResult } from "../../../client/src/types";
import { SQL_LIMITS } from "../constants";
import type { OwnerSession } from "./owner-sessions";

const ROWS_PER_FETCH = 100;
const CURSOR = '"caller_rows"';
/** What Postgres takes in `declare ... cursor for` (PostgreSQL 18 docs, DECLARE). */
const CURSOR_WORDS: readonly string[] = ["select", "table", "values"];
/** Whose command tag counts rows changed, not rows read. */
const CHANGES_ROWS: readonly string[] = ["INSERT", "UPDATE", "DELETE", "MERGE"];

export interface RowRequest {
  readonly text: string;
  readonly values: readonly unknown[];
  readonly maxRows: number;
}

interface Rows {
  readonly fields: readonly FieldDef[];
  readonly rows: readonly (readonly JsonValue[])[];
  readonly affectedRows: number | null;
  readonly truncated: boolean;
}

const bytesOf = (row: unknown): number =>
  Buffer.byteLength(JSON.stringify(row));

/** Takes rows until either limit; always at least one. */
class AnswerRows {
  readonly rows: JsonValue[][] = [];
  isFull = false;
  private bytes = 0;

  constructor(private readonly maxRows: number) {}

  add(rows: readonly JsonValue[][]): void {
    for (const row of rows) {
      this.bytes += bytesOf(row);
      const isOver =
        this.rows.length >= this.maxRows ||
        (this.rows.length > 0 && this.bytes > SQL_LIMITS.answerBytes);
      if (isOver) {
        this.isFull = true;
        return;
      }
      this.rows.push(row);
    }
  }
}

/** Reads through a cursor, so a large table is never held here whole. */
async function readThroughCursor(
  session: OwnerSession,
  { text, values, maxRows }: RowRequest,
): Promise<Rows> {
  await session.one(`declare ${CURSOR} no scroll cursor for ${text}`, values);
  const answer = new AnswerRows(maxRows);
  let batch: QueryArrayResult;
  do {
    batch = await session.one(`fetch forward ${ROWS_PER_FETCH} from ${CURSOR}`);
    answer.add(batch.rows);
  } while (!answer.isFull && batch.rows.length === ROWS_PER_FETCH);
  await session.one(`close ${CURSOR}`);
  return {
    fields: batch.fields,
    rows: answer.rows,
    affectedRows: null,
    truncated: answer.isFull,
  };
}

async function runWhole(
  session: OwnerSession,
  { text, values, maxRows }: RowRequest,
): Promise<Rows> {
  const result = await session.one(text, values);
  const answer = new AnswerRows(maxRows);
  answer.add(result.rows);
  const isChange = CHANGES_ROWS.includes(result.command);
  return {
    fields: result.fields,
    rows: answer.rows,
    affectedRows: isChange ? result.rowCount : null,
    truncated: answer.isFull,
  };
}

export const runRows = (
  session: OwnerSession,
  firstWord: string,
  request: RowRequest,
): Promise<Rows> =>
  CURSOR_WORDS.includes(firstWord)
    ? readThroughCursor(session, request)
    : runWhole(session, request);

/** Every name here is written in full: the caller's statement may have changed what a short one means. */
const TYPE_NAMES = `
  select o::pg_catalog.text, pg_catalog.format_type(o, null)
    from pg_catalog.unnest($1::pg_catalog.oid[]) o`;

export async function runStatement(
  session: OwnerSession,
  firstWord: string,
  request: RowRequest,
): Promise<SqlResult> {
  const answer = await runRows(session, firstWord, request);
  const oids = [...new Set(answer.fields.map((field) => field.dataTypeID))];
  const types = await session.one(TYPE_NAMES, [oids]);
  const names = new Map<string, string>(
    types.rows.map(([oid, name]) => [String(oid), String(name)]),
  );
  return {
    columns: answer.fields.map(({ name, dataTypeID }) => ({
      name,
      type: names.get(String(dataTypeID)) ?? "unknown",
    })),
    rows: answer.rows,
    affected_rows: answer.affectedRows,
    truncated: answer.truncated,
  };
}
