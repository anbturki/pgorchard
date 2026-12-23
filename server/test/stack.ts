import { fileURLToPath } from "node:url";
import { Client } from "pg";
import {
  createDatabaseClient,
  type DatabaseClient,
  type Operation,
  type Row,
} from "../../client/src/index";

export function variable(name: string): string {
  const value = process.env[name];
  if (value === undefined) {
    throw new Error(`run through scripts/test.sh: ${name}`);
  }
  return value;
}

export const adminKey = variable("ADMIN_KEY");
export const readKey = variable("READ_KEY");
export const serverUrl = `http://127.0.0.1:${variable("SERVER_PORT")}`;
export const shopUrl = `http://127.0.0.1:${variable("SHOP_SERVER_PORT")}`;

export const app = createDatabaseClient({ url: serverUrl, key: adminKey });
export const shop = createDatabaseClient({ url: shopUrl, key: adminKey });
export const reader = createDatabaseClient({ url: serverUrl, key: readKey });

/** Waits for the operation a call started, and rejects with its failure. */
export async function done(
  client: DatabaseClient,
  started: Promise<Operation>,
): Promise<Operation> {
  return client.operations.wait(await started, { everyMs: 100 });
}

export async function codeOf(attempt: Promise<unknown>): Promise<unknown> {
  const error = await attempt.then(
    () => null,
    (refusal: unknown) => refusal,
  );
  return error instanceof Error && "code" in error ? error.code : error;
}

/** Straight to Postgres, as the app itself connects. */
export async function direct(
  user: "app_owner" | "shop_owner" | "guest" | "postgres",
  database: string,
  sql: string,
): Promise<readonly Row[]> {
  const client = new Client({
    host: "127.0.0.1",
    port: Number(variable("POSTGRES_PORT")),
    user,
    password: variable(
      user === "postgres" ? "POSTGRES_PASSWORD" : "APP_DB_PASSWORD",
    ),
    database,
  });
  await client.connect();
  try {
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

export async function inContainer(
  service: string,
  ...command: string[]
): Promise<void> {
  const container = `${variable("COMPOSE_PROJECT_NAME")}-${service}-1`;
  await run(["docker", "exec", container, ...command]);
}

/** Restarts the container and waits until it serves again. */
export async function restart(service: string, url: string): Promise<void> {
  await run([
    "docker",
    "restart",
    `${variable("COMPOSE_PROJECT_NAME")}-${service}-1`,
  ]);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const isReady = await fetch(`${url}/readyz`).then(
      ({ ok }) => ok,
      () => false,
    );
    if (isReady) return;
    await Bun.sleep(200);
  }
  throw new Error(`${service} did not come back`);
}

async function run(command: string[]): Promise<void> {
  const child = Bun.spawn(command, {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    stdout: "ignore",
    stderr: "pipe",
  });
  if ((await child.exited) === 0) return;
  throw new Error(await new Response(child.stderr).text());
}
