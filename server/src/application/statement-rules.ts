import type { Warning } from "../../../client/src/types";
import { AppError } from "../errors";
import type { Statement } from "./sql-text";

/** Would end the transaction a statement runs in, and with it the promise that all of it happens or none. */
const TRANSACTION_WORDS: readonly string[] = [
  "abort",
  "begin",
  "commit",
  "end",
  "release",
  "rollback",
  "savepoint",
  "start",
];

const ROW_STATEMENTS: readonly string[] = [
  "analyze",
  "call",
  "delete",
  "do",
  "explain",
  "insert",
  "merge",
  "refresh",
  "select",
  "show",
  "table",
  "truncate",
  "update",
  "values",
  "with",
];

/** First words of a migration's statement that call no code chosen by the script itself. */
const PLAIN_IN_MIGRATIONS: readonly string[] = [
  "alter",
  "analyze",
  "comment",
  "create",
  "delete",
  "drop",
  "grant",
  "insert",
  "lock",
  "merge",
  "refresh",
  "reindex",
  "reset",
  "revoke",
  "security",
  "set",
  "truncate",
  "update",
  "with",
];
const RUNS_CODE: readonly string[] = ["call", "do", "execute", "explain"];
const REMOVES_ROWS: readonly string[] = ["delete", "truncate", "merge"];

export function refuseTransactionControl({ words }: Statement): void {
  const [first = "", second] = words;
  const isPrepared = first === "prepare" && second === "transaction";
  if (!TRANSACTION_WORDS.includes(first) && !isPrepared) return;
  throw new AppError("statement_not_allowed", {
    detail: `\`${first}\` cannot run here: the server runs the transaction itself.`,
  });
}

export function refuseSchemaChange({ words: [first = ""] }: Statement): void {
  if (!ROW_STATEMENTS.includes(first)) {
    throw new AppError("schema_change_not_allowed");
  }
}

function rowWarning({ words }: Statement) {
  const [first = ""] = words;
  const isWith = first === "with";
  const removes =
    REMOVES_ROWS.includes(first) || (isWith && words.includes("delete"));
  if (removes) {
    return { code: "removes_rows", detail: "This removes rows." } as const;
  }
  const updates = first === "update" || (isWith && words.includes("update"));
  if (updates && !words.includes("where")) {
    return {
      code: "changes_all_rows",
      detail: "This update has no `where`, so it changes every row.",
    } as const;
  }
  return null;
}

function dropWarning({ words }: Statement) {
  const [first] = words;
  const isDrop =
    first === "drop" || (first === "alter" && words.includes("drop"));
  if (!isDrop) return null;
  return { code: "drops_object", detail: "This drops something." } as const;
}

const CODE_WARNING = {
  code: "runs_code",
  detail: "This runs code whose effect cannot be read from the statement.",
} as const;

/** What a person should agree to, read from the words of a statement for its rows. It guards against accidents; the key is what guards against people. */
export function rowStatementWarnings(statement: Statement): readonly Warning[] {
  const [first = ""] = statement.words;
  const warning = RUNS_CODE.includes(first)
    ? CODE_WARNING
    : rowWarning(statement);
  return warning === null ? [] : [{ ...warning, statement: 1 }];
}

const SERVER_OBJECTS: readonly string[] = [
  "database",
  "group",
  "parameter",
  "role",
  "system",
  "tablespace",
  "user",
];
const MAKES_OR_DROPS: readonly string[] = ["alter", "create", "drop"];
const GRANTS: readonly string[] = ["grant", "revoke"];

/** Roles and databases are the whole server's: a trial run shows no change to them, and every branch shares them. */
function serverWarning({ words }: Statement) {
  const [first = "", second = ""] = words;
  const isOwned = second === "owned" && ["drop", "reassign"].includes(first);
  const isObject =
    MAKES_OR_DROPS.includes(first) && SERVER_OBJECTS.includes(second);
  const on = words.indexOf("on");
  const isGrant =
    GRANTS.includes(first) &&
    (on < 0 || SERVER_OBJECTS.includes(words[on + 1] ?? ""));
  if (!isOwned && !isObject && !isGrant) return null;
  return {
    code: "changes_server",
    detail:
      "This changes roles or a database, not only this branch, and the trial run does not show it.",
  } as const;
}

export function migrationWarnings(
  statements: readonly Statement[],
): readonly Warning[] {
  return statements.flatMap((statement, index) => {
    const isPlain = PLAIN_IN_MIGRATIONS.includes(statement.words[0] ?? "");
    const found = [
      isPlain ? null : CODE_WARNING,
      rowWarning(statement),
      dropWarning(statement),
      serverWarning(statement),
    ];
    return found
      .filter((warning) => warning !== null)
      .map((warning) => ({ ...warning, statement: index + 1 }));
  });
}
