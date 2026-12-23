import { escapeIdentifier } from "pg";
import type { JsonValue, Row, TableDetail } from "../../../client/src/types";
import { AppError } from "../errors";
import type { OwnerSession } from "./owner-sessions";
import { runRows } from "./statement-runner";

/*
 * These statements run on the caller's path, since a trigger or a default of
 * theirs may need it. So every operator, type and function is written with
 * its schema: nothing in `public` can answer in its place.
 */

export type RowPosition =
  | { readonly after: readonly string[] }
  | { readonly offset: number };

export interface RowPage {
  readonly rows: readonly Row[];
  readonly next: RowPosition | null;
}

export type Table = Pick<
  TableDetail,
  "schema" | "name" | "columns" | "primary_key"
>;

const pathOf = ({ schema, name }: Table): string =>
  `${escapeIdentifier(schema)}.${escapeIdentifier(name)}`;

const columnsIn = (alias: string, names: readonly string[]): string =>
  names.map((name) => `${alias}.${escapeIdentifier(name)}`).join(", ");

const listed = (names: readonly string[]): string =>
  names.map((name) => escapeIdentifier(name)).join(", ");

function toRow(names: readonly string[], values: readonly JsonValue[]): Row {
  return Object.fromEntries(
    names.map((name, index) => [name, values[index] ?? null]),
  );
}

function positionClause(
  { columns, primary_key: key }: Table,
  position: RowPosition | null,
) {
  if (position === null) return { where: "", offset: "", values: [] };
  if ("offset" in position) {
    return {
      where: "",
      offset: "offset $1::pg_catalog.int8",
      values: [position.offset],
    };
  }
  const typeOf = new Map(columns.map(({ name, type }) => [name, type]));
  const places = key.map((name, index) => `$${index + 1}::${typeOf.get(name)}`);
  return {
    where: `where (${columnsIn("t", key)}) operator(pg_catalog.>) (${places.join(", ")})`,
    offset: "",
    values: position.after,
  };
}

/** Ordered by the primary key, or as stored when there is none. */
export async function readRowPage(
  session: OwnerSession,
  table: Table,
  limit: number,
  position: RowPosition | null,
): Promise<RowPage> {
  const names = table.columns.map(({ name }) => name);
  const key = table.primary_key;
  const { where, offset, values } = positionClause(table, position);
  const order = key.map(
    (name) => `t.${escapeIdentifier(name)} using operator(pg_catalog.<)`,
  );
  const selected = [
    ...names.map((name) => `t.${escapeIdentifier(name)}`),
    ...key.map((name) => `t.${escapeIdentifier(name)}::pg_catalog.text`),
  ];
  const text = [
    `select ${selected.join(", ")} from ${pathOf(table)} t`,
    where,
    order.length > 0 ? `order by ${order.join(", ")}` : "",
    offset,
  ].join(" ");
  const answer = await runRows(session, "select", {
    text,
    values,
    maxRows: limit,
  });
  return {
    rows: answer.rows.map((row) => toRow(names, row)),
    next: answer.truncated ? nextOf(answer.rows, names.length, position) : null,
  };
}

function nextOf(
  rows: readonly (readonly JsonValue[])[],
  columns: number,
  position: RowPosition | null,
): RowPosition {
  const after = rows.at(-1)?.slice(columns).map(String) ?? [];
  if (after.length > 0) return { after };
  const start = position !== null && "offset" in position ? position.offset : 0;
  return { offset: start + rows.length };
}

function refuseUnknown(table: Table, names: readonly string[]): void {
  const known = new Set(table.columns.map(({ name }) => name));
  const unknown = names.find((name) => !known.has(name));
  if (unknown === undefined) return;
  throw new AppError("invalid_request", {
    param: unknown,
    detail: `\`${unknown}\` is not a column of this table.`,
  });
}

function refuseWrongKey({ primary_key }: Table, key: Row): void {
  if (primary_key.length === 0) throw new AppError("table_has_no_key");
  const names = Object.keys(key);
  const isWhole =
    names.length === primary_key.length &&
    primary_key.every((name) => (key[name] ?? null) !== null);
  if (isWhole) return;
  throw new AppError("invalid_request", {
    param: "key",
    detail: `A key names exactly: ${primary_key.join(", ")}.`,
  });
}

/** Postgres itself turns the JSON into the columns' types. */
const asRow = (table: Table, place: number): string =>
  `pg_catalog.jsonb_populate_record(null::${pathOf(table)}, $${place}::pg_catalog.jsonb)`;

const keyMatches = (table: Table, alias: string): string =>
  table.primary_key
    .map((name) => {
      const column = escapeIdentifier(name);
      return `t.${column} operator(pg_catalog.=) ${alias}.${column}`;
    })
    .join(" and ");

async function changedRow(
  session: OwnerSession,
  table: Table,
  text: string,
  values: readonly unknown[],
): Promise<Row | null> {
  const names = table.columns.map(({ name }) => name);
  const { rows } = await session.one(
    `${text} returning ${columnsIn("t", names)}`,
    values,
  );
  return rows[0] === undefined ? null : toRow(names, rows[0]);
}

export async function insertRows(
  session: OwnerSession,
  table: Table,
  rows: readonly Row[],
): Promise<readonly Row[]> {
  const inserted: Row[] = [];
  for (const row of rows) {
    const names = Object.keys(row);
    refuseUnknown(table, names);
    const text =
      names.length === 0
        ? `insert into ${pathOf(table)} as t default values`
        : `insert into ${pathOf(table)} as t (${listed(names)}) select ${columnsIn("v", names)} from ${asRow(table, 1)} v`;
    const values = names.length === 0 ? [] : [JSON.stringify(row)];
    const made = await changedRow(session, table, text, values);
    if (made !== null) inserted.push(made);
  }
  return inserted;
}

export async function updateRow(
  session: OwnerSession,
  table: Table,
  key: Row,
  changes: Row,
): Promise<Row> {
  refuseWrongKey(table, key);
  const names = Object.keys(changes);
  refuseUnknown(table, names);
  const sets = names.map(
    (name) => `${escapeIdentifier(name)} = v.${escapeIdentifier(name)}`,
  );
  const row = await changedRow(
    session,
    table,
    `update ${pathOf(table)} t set ${sets.join(", ")}
       from ${asRow(table, 1)} v, ${asRow(table, 2)} k
      where ${keyMatches(table, "k")}`,
    [JSON.stringify(changes), JSON.stringify(key)],
  );
  if (row === null) throw new AppError("row_not_found");
  return row;
}

/** All of them or none. */
export async function deleteRows(
  session: OwnerSession,
  table: Table,
  keys: readonly Row[],
): Promise<void> {
  for (const key of keys) {
    refuseWrongKey(table, key);
    const row = await changedRow(
      session,
      table,
      `delete from ${pathOf(table)} t using ${asRow(table, 1)} k where ${keyMatches(table, "k")}`,
      [JSON.stringify(key)],
    );
    if (row === null) throw new AppError("row_not_found");
  }
}
