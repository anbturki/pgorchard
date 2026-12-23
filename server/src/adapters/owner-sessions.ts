import type { Duplex } from "node:stream";
import {
  Client,
  type CustomTypesConfig,
  type QueryArrayConfig,
  type QueryArrayResult,
  types,
} from "pg";
import { SQL_LIMITS } from "../constants";
import { AppError } from "../errors";
import { PRODUCT_NAME } from "../product";
import { type Endpoint, tlsOf } from "./postgres-endpoint";
import { sqlStateOf } from "./postgres-failure";

/** Where a statement's unqualified names are looked up. `system` is for this server's own statements. `app` is for the caller's: Postgres still looks in `pg_catalog` before `public`. */
const SEARCH_PATHS = {
  system: "pg_catalog,pg_temp",
  app: "public,pg_temp",
} as const;

const CONNECT_TIMEOUT_MS = 10_000;
/** Postgres ends a slow statement itself; this much later the connection is taken for dead. */
const SILENCE_MARGIN_MS = 10_000;

/** Fixed, whatever the database's own settings are, so values read back the same and strings are split the way Postgres reads them. */
const FIXED_SETTINGS = [
  "standard_conforming_strings=on",
  "datestyle=ISO",
  "intervalstyle=postgres",
  "bytea_output=hex",
  "extra_float_digits=1",
  "client_connection_check_interval=10000",
];

export interface SessionSettings {
  readonly path: keyof typeof SEARCH_PATHS;
  readonly isReadOnly?: boolean;
  /** Every statement sees the database as it was at the first. */
  readonly isSnapshot?: boolean;
  /** Rolled back at the end, whatever happened. */
  readonly isUndone?: boolean;
  readonly statementTimeoutMs: number;
  readonly lockTimeoutMs?: number;
}

export interface OwnerSession {
  rows(
    text: string,
    values?: readonly unknown[],
  ): Promise<readonly Record<string, unknown>[]>;
  /** One statement over the extended protocol, which takes no second one. Rows come as arrays. */
  one(text: string, values?: readonly unknown[]): Promise<QueryArrayResult>;
}

/** Numbers JSON can hold exactly, booleans and JSON as themselves; everything else as Postgres writes it. */
const VALUE_PARSERS = new Map<number, (text: string) => unknown>([
  [types.builtins.BOOL, (text) => text === "t"],
  [types.builtins.INT2, Number],
  [types.builtins.INT4, Number],
  [types.builtins.FLOAT4, finiteOrText],
  [types.builtins.FLOAT8, finiteOrText],
  [types.builtins.JSON, (text) => JSON.parse(text)],
  [types.builtins.JSONB, (text) => JSON.parse(text)],
]);

function finiteOrText(text: string): number | string {
  const value = Number(text);
  return Number.isFinite(value) ? value : text;
}

const valueTypes: CustomTypesConfig = {
  getTypeParser: (oid: number) =>
    VALUE_PARSERS.get(oid) ?? ((text: string) => text),
};

function clientOf(
  endpoint: Endpoint,
  database: string,
  settings: SessionSettings,
): Client {
  const options = [
    `search_path=${SEARCH_PATHS[settings.path]}`,
    `lock_timeout=${settings.lockTimeoutMs ?? settings.statementTimeoutMs}`,
    ...FIXED_SETTINGS,
  ];
  return new Client({
    host: endpoint.host,
    port: endpoint.port,
    user: endpoint.user,
    password: endpoint.password,
    database,
    ssl: tlsOf(endpoint),
    options: options.map((setting) => `-c ${setting}`).join(" "),
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: settings.statementTimeoutMs,
    query_timeout: settings.statementTimeoutMs + SILENCE_MARGIN_MS,
    application_name: PRODUCT_NAME,
    keepAlive: true,
  });
}

async function connect(client: Client): Promise<void> {
  /** An error nobody listens to ends the process. The query on the lost connection fails by itself. */
  client.on("error", () => {});
  await client.connect().catch((cause) => {
    throw new AppError("unavailable", { cause });
  });
}

/** `@types/pg` does not know `queryMode`. */
interface ExtendedQuery extends QueryArrayConfig<unknown[]> {
  readonly queryMode: "extended";
}

const beginOf = ({ isReadOnly, isSnapshot }: SessionSettings): string =>
  [
    "begin",
    isSnapshot ? "isolation level repeatable read" : "",
    isReadOnly ? "read only" : "",
  ].join(" ");

/** `@types/pg` does not know the connection. */
interface OpenClient {
  readonly processID: number;
  readonly connection: { readonly stream: Duplex };
}

/** Rows are held here before they can be counted, so the bytes are counted as they come in. */
function limitReceived(client: Client): () => boolean {
  const { stream } = (client as unknown as OpenClient).connection;
  let received = 0;
  const isOver = () => received > SQL_LIMITS.receivedBytes;
  stream.on("data", (chunk: Buffer) => {
    received += chunk.byteLength;
    if (isOver()) stream.destroy();
  });
  return isOver;
}

/** What `pg` says when its own `query_timeout` passed. */
const READ_TIMEOUT = "Query read timeout";

const isLostConnection = (error: unknown): boolean =>
  error instanceof Error && error.message.startsWith("Connection terminated");

function lostSession(cause: unknown, isOverLimit: boolean): unknown {
  if (isOverLimit) {
    return new AppError("statement_failed", {
      detail: "Its rows are too large to answer. Ask for less.",
      cause,
    });
  }
  if (cause instanceof Error && cause.message === READ_TIMEOUT) {
    return new AppError("statement_failed", {
      detail: "It ran longer than this server allows.",
      cause,
    });
  }
  return isLostConnection(cause)
    ? new AppError("unavailable", { cause })
    : cause;
}

const END_SESSION = `
  select pg_terminate_backend(pid) from pg_stat_activity
   where pid = $1 and usename = current_user and backend_start = $2::timestamptz`;
const STARTED_AT = `
  select s.backend_start::pg_catalog.text as started_at from pg_catalog.pg_stat_activity s
   where s.pid operator(pg_catalog.=) pg_catalog.pg_backend_pid()`;
const END_SESSION_SETTINGS = {
  path: "system",
  statementTimeoutMs: 5_000,
} as const;

/**
 * Opens connections as the owner of the managed databases. Each piece of work
 * gets a new one, closed at the end, so nothing a caller's statement set up
 * reaches the next caller.
 */
export function createOwnerSessions(endpoint: Endpoint) {
  /** Postgres does not notice a client that left while a statement runs, and the statement may have taken its own time limit away. */
  async function endSession(
    database: string,
    pid: number,
    startedAt: unknown,
  ): Promise<void> {
    const client = clientOf(endpoint, database, END_SESSION_SETTINGS);
    try {
      await connect(client);
      await client.query(END_SESSION, [pid, startedAt]);
    } finally {
      await client.end();
    }
  }

  return {
    /** Runs the work in one transaction, rolled back when it throws. */
    async transaction<T>(
      database: string,
      settings: SessionSettings,
      work: (session: OwnerSession) => Promise<T>,
    ): Promise<T> {
      const client = clientOf(endpoint, database, settings);
      await connect(client);
      const isOverLimit =
        settings.path === "app" ? limitReceived(client) : () => false;
      let startedAt: unknown;
      try {
        await client.query(beginOf(settings));
        /** After a first query, Postgres lets nothing turn a read-only transaction into a writing one. */
        startedAt = (await client.query(STARTED_AT)).rows[0]?.started_at;
        const result = await work({
          rows: async (text, values = []) =>
            (await client.query(text, [...values])).rows,
          one(text, values = []) {
            const statement: ExtendedQuery = {
              text,
              values: [...values],
              rowMode: "array",
              queryMode: "extended",
              types: valueTypes,
            };
            return client.query(statement);
          },
        });
        await client.query(settings.isUndone ? "rollback" : "commit");
        return result;
      } catch (error) {
        const isAnswer =
          error instanceof AppError || sqlStateOf(error) !== null;
        if (isAnswer) throw error;
        const { processID } = client as unknown as OpenClient;
        await endSession(database, processID, startedAt).catch(() => {});
        throw lostSession(error, isOverLimit());
      } finally {
        /** Closing ends an unfinished transaction. */
        void client.end().catch(() => {});
      }
    },
  };
}

export type OwnerSessions = ReturnType<typeof createOwnerSessions>;
