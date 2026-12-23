import type { SchemaDifference, Warning } from "../../../client/src/types";
import type { SchemaObjectKind } from "../constants";

export interface SchemaObject {
  /** Stays the same when the object is renamed; means nothing in another database. */
  readonly id: string;
  readonly kind: SchemaObjectKind;
  readonly schema: string;
  readonly table: string | null;
  readonly name: string;
  readonly definition: string;
}

type KeyOf = (object: SchemaObject) => string;

export const byId: KeyOf = ({ id }) => id;
export const byName: KeyOf = ({ kind, schema, table, name }) =>
  JSON.stringify([kind, schema, table, name]);

const shown = ({ schema, table, name, definition }: SchemaObject) => {
  const path = [schema, table, name].filter((part) => part !== null).join(".");
  return definition === "" ? path : `${path}: ${definition}`;
};

/** A removed table says enough: its columns, indexes and grants went with it. */
function withoutPartsOfRemovedTables(
  differences: readonly SchemaDifference[],
): readonly SchemaDifference[] {
  const removed = new Set(
    differences
      .filter(({ change, table }) => change === "removed" && table === null)
      .map(({ schema, name }) => JSON.stringify([schema, name])),
  );
  return differences.filter(({ change, schema, table }) => {
    if (change !== "removed" || table === null) return true;
    return !removed.has(JSON.stringify([schema, table]));
  });
}

export function differencesOf(
  before: readonly SchemaObject[],
  after: readonly SchemaObject[],
  keyOf: KeyOf,
): readonly SchemaDifference[] {
  const later = new Map(after.map((object) => [keyOf(object), object]));
  const earlier = new Set(before.map(keyOf));
  const kept = before.flatMap((object): SchemaDifference[] => {
    const { kind, schema, table, name } = object;
    const place = { kind, schema, table, name };
    const now = later.get(keyOf(object));
    if (now === undefined) {
      return [
        { change: "removed", ...place, before: shown(object), after: null },
      ];
    }
    if (shown(now) === shown(object)) return [];
    return [
      {
        change: "changed",
        ...place,
        before: shown(object),
        after: shown(now),
      },
    ];
  });
  const added = after
    .filter((object) => !earlier.has(keyOf(object)))
    .map(
      (object): SchemaDifference => ({
        change: "added",
        kind: object.kind,
        schema: object.schema,
        table: object.table,
        name: object.name,
        before: null,
        after: shown(object),
      }),
    );
  return withoutPartsOfRemovedTables([...kept, ...added]);
}

const LOSES_DATA: readonly SchemaObjectKind[] = [
  "table",
  "materialized_view",
  "schema",
];
const DECIDES_ACCESS: readonly SchemaObjectKind[] = ["policy", "grant"];

function warningOf(difference: SchemaDifference) {
  const { change, kind, schema, table, name } = difference;
  const path = [schema, table, name].filter((part) => part !== null).join(".");
  if (DECIDES_ACCESS.includes(kind)) {
    return {
      code: "changes_access",
      detail: `The ${kind} ${path} is ${change}.`,
    } as const;
  }
  if (change === "removed" && LOSES_DATA.includes(kind)) {
    return {
      code: "removes_table",
      detail: `The ${kind.replace("_", " ")} ${path} is removed, with its rows.`,
    } as const;
  }
  if (change === "removed" && kind === "column") {
    return {
      code: "removes_column",
      detail: `The column ${path} is removed, with its values.`,
    } as const;
  }
  return null;
}

/** The type stands first in a column's definition, up to the marker the catalogue query puts after it. */
const TYPE_END = " |";
const typeIn = (text: string | null) =>
  text?.slice(text.indexOf(": ") + 2, text.indexOf(TYPE_END));

/** Row level security stands in a table's own definition. */
function changeWarningOf(difference: SchemaDifference) {
  const { change, kind, schema, table, name, before, after } = difference;
  if (change !== "changed") return null;
  if (kind === "column" && typeIn(before) !== typeIn(after)) {
    return {
      code: "changes_column_type",
      detail: `The column ${schema}.${table}.${name} changes from ${typeIn(before)} to ${typeIn(after)}.`,
    } as const;
  }
  const hadSecurity = before?.includes("row security on") === true;
  if (kind === "table" && hadSecurity && !after?.includes("row security on")) {
    return {
      code: "changes_access",
      detail: `Row level security is turned off for ${schema}.${name}.`,
    } as const;
  }
  return null;
}

/** Postgres lets everyone call a new function, so that says nothing about the script. */
function isDefaultGrant(
  { change, kind, schema, table, name }: SchemaDifference,
  newFunctions: ReadonlySet<string>,
): boolean {
  const isNewGrant = change === "added" && kind === "grant";
  return (
    isNewGrant &&
    name === "public" &&
    newFunctions.has(JSON.stringify([schema, table]))
  );
}

const newFunctionsIn = (differences: readonly SchemaDifference[]) =>
  new Set(
    differences
      .filter(({ change, kind }) => change === "added" && kind === "function")
      .map(({ schema, name }) => JSON.stringify([schema, name])),
  );

export function differenceWarnings(
  differences: readonly SchemaDifference[],
): readonly Warning[] {
  const newFunctions = newFunctionsIn(differences);
  return differences
    .filter((difference) => !isDefaultGrant(difference, newFunctions))
    .flatMap((difference) => [
      warningOf(difference),
      changeWarningOf(difference),
    ])
    .filter((warning) => warning !== null)
    .map((warning) => ({ ...warning, statement: null }));
}
