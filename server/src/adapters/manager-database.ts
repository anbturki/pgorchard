import { Pool } from "pg";
import { PRODUCT_NAME } from "../product";
import { type Endpoint, tlsOf } from "./postgres-endpoint";

export interface Query {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<readonly Record<string, unknown>[]>;
}

export interface ManagerDatabase extends Query {
  transaction<T>(work: (sql: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const CONNECT_TIMEOUT_MS = 10_000;
/** Making a database can wait for a checkpoint. */
const STATEMENT_TIMEOUT_MS = 120_000;
const POOL_SIZE = 10;

/** Every connection looks names up in the system catalogue alone, so nothing planted in `public` can answer to a name used here. The connection's own setting beats the database's and the role's. */
export const PINNED_PATH = "-c search_path=pg_catalog,pg_temp";

export function createManagerDatabase(
  endpoint: Endpoint,
  database: string,
  onError: (error: Error) => void,
): ManagerDatabase {
  const pool = new Pool({
    host: endpoint.host,
    port: endpoint.port,
    user: endpoint.user,
    password: endpoint.password,
    database,
    ssl: tlsOf(endpoint),
    options: PINNED_PATH,
    max: POOL_SIZE,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    application_name: PRODUCT_NAME,
    keepAlive: true,
  });
  pool.on("error", onError);
  /** The pool listens only to idle connections, and an error nobody listens to ends the process. Queries on a lost connection fail by themselves. */
  pool.on("connect", (client) => client.on("error", () => {}));

  return {
    query: async (text, values = []) =>
      (await pool.query(text, [...values])).rows,
    async transaction(work) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("begin isolation level read committed");
        const result = await work({
          query: async (text, values = []) =>
            (await client.query(text, [...values])).rows,
        });
        await client.query("commit");
        return result;
      } catch (error) {
        await client.query("rollback").catch((failed: Error) => {
          broken = failed;
        });
        throw error;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}
