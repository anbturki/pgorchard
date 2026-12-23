import { AppError } from "../errors";

const SQL_STATE = /^[0-9A-Z]{5}$/;

/** `deadlock_detected`, `lock_not_available`, `query_canceled`, `admin_shutdown`: nothing is wrong with the statement itself. */
const REASONS: Readonly<Record<string, string>> = {
  "40P01": "It met a deadlock. Try again.",
  "55P03": "It waited too long for a lock another session holds. Try again.",
  "57014": "It ran longer than this server allows.",
  "57P01": "The connection was ended by the server.",
};

export const sqlStateOf = (error: unknown): string | null => {
  if (!(error instanceof Error) || !("code" in error)) return null;
  const code = String(error.code);
  return SQL_STATE.test(code) ? code : null;
};

/** What Postgres said about the caller's own statement, for the caller; any other error stays as it is. */
export function statementFailure(error: unknown, prefix = ""): unknown {
  const code = sqlStateOf(error);
  if (code === null || !(error instanceof Error)) return error;
  const reason = REASONS[code] ?? error.message;
  return new AppError("statement_failed", {
    detail: `${prefix}${reason} (SQLSTATE ${code})`,
    cause: error,
  });
}
