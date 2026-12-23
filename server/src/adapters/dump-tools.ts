import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError } from "../errors";
import { PRODUCT_NAME } from "../product";
import { PINNED_PATH } from "./manager-database";

/** `pg_dump` and `pg_restore` as child processes. They get their login by environment, never by argument, and nothing of this server's own environment. */

export const DUMP_TLS = ["off", "encrypt", "verify"] as const;

export interface DumpTarget {
  readonly host: string;
  /** Dialled instead of looking `host` up again; `host` is then only checked against the certificate. */
  readonly address: string | null;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  readonly tls: (typeof DUMP_TLS)[number];
  /** `null` uses the system's roots. */
  readonly caFile: string | null;
}

export interface DumpOptions {
  readonly format: "custom" | "plain";
  readonly schemaOnly: boolean;
  /** Leaves out grants, whose roles another server may not have. */
  readonly withPermissions: boolean;
  /** 0 to 9. */
  readonly compression: number;
  readonly onlySchemas?: readonly string[];
  readonly excludedSchemas: readonly string[];
  /** Dumps what another session saw. */
  readonly snapshot?: string;
}

export interface DumpStream {
  readonly bytes: ReadableStream<Uint8Array>;
  /** Settles when the dump ended; rejects when it is not whole. */
  readonly finished: Promise<void>;
}

const SSL_MODES = {
  off: "disable",
  encrypt: "require",
  verify: "verify-full",
} as const;
const CONNECT_TIMEOUT_SECONDS = "15";
const MAX_MESSAGE_LENGTH = 2_000;
const LOCK_WAIT = "--lock-wait-timeout=60s";

const BASE_ENVIRONMENT = {
  PATH: process.env.PATH ?? "",
  /** No service file, password file or certificate of this machine's user is read. */
  HOME: "/nonexistent",
  LC_ALL: "C",
};

function environmentOf(target: DumpTarget): Record<string, string> {
  const environment: Record<string, string> = {
    ...BASE_ENVIRONMENT,
    PGHOST: target.host,
    PGPORT: String(target.port),
    PGUSER: target.user,
    PGPASSWORD: target.password,
    PGDATABASE: target.database,
    PGSSLMODE: SSL_MODES[target.tls],
    PGGSSENCMODE: "disable",
    PGCONNECT_TIMEOUT: CONNECT_TIMEOUT_SECONDS,
    PGOPTIONS: PINNED_PATH,
    PGAPPNAME: PRODUCT_NAME,
  };
  if (target.address !== null) environment.PGHOSTADDR = target.address;
  if (target.tls === "verify") {
    environment.PGSSLROOTCERT = target.caFile ?? "system";
  }
  return environment;
}

/** In these patterns only a quoted name is taken letter by letter (PostgreSQL 18 docs, psql, Patterns). */
const literalPattern = (name: string): string =>
  `"${name.replaceAll('"', '""')}"`;

function dumpArguments(options: DumpOptions): string[] {
  const { onlySchemas = [], excludedSchemas, snapshot } = options;
  return [
    `--format=${options.format}`,
    "--encoding=UTF8",
    ...(options.format === "custom"
      ? [`--compress=${options.compression}`]
      : []),
    "--no-owner",
    "--no-publications",
    "--no-subscriptions",
    "--no-password",
    LOCK_WAIT,
    ...(snapshot === undefined ? [] : [`--snapshot=${snapshot}`]),
    ...(options.schemaOnly ? ["--schema-only"] : []),
    ...(options.withPermissions ? [] : ["--no-privileges"]),
    ...onlySchemas.map((name) => `--schema=${literalPattern(name)}`),
    ...excludedSchemas.map(
      (name) => `--exclude-schema=${literalPattern(name)}`,
    ),
  ];
}

const MESSAGE_PREFIX = /^pg_(dump|restore): (error|detail|hint): /;

/** The tool's own words about the failure, without the statement it was at. */
function failureText(tool: string, output: string): string {
  const lines = output
    .split("\n")
    .filter((line) => MESSAGE_PREFIX.test(line) || line.startsWith("DETAIL: "));
  const text = lines.length > 0 ? lines.join("\n") : `${tool} failed`;
  return text.slice(0, MAX_MESSAGE_LENGTH);
}

/** Keeps the end of what the tool said, whatever its length. */
async function tailOf(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text = (text + decoder.decode(chunk, { stream: true })).slice(-65_536);
  }
  return text;
}

async function outcomeOf(
  tool: string,
  child: Bun.Subprocess<"ignore" | "pipe", "pipe", "pipe">,
  signal: AbortSignal,
): Promise<void> {
  const [code, said] = await Promise.all([child.exited, tailOf(child.stderr)]);
  if (signal.aborted) throw signal.reason;
  if (code === 0) return;
  throw new AppError("copy_failed", { detail: failureText(tool, said) });
}

export function startDump(
  target: DumpTarget,
  options: DumpOptions,
  signal: AbortSignal,
): DumpStream {
  signal.throwIfAborted();
  const child = Bun.spawn(["pg_dump", ...dumpArguments(options)], {
    env: environmentOf(target),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal,
  });
  const finished = outcomeOf("pg_dump", child, signal);
  /** Whoever reads the bytes awaits it later; until then a failure is not unhandled. */
  finished.catch(() => {});
  return { bytes: child.stdout, finished };
}

/** Read to its end even when the reader stops early, so whoever counts the bytes sees them all. */
function everyByteOf(
  bytes: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const reader = bytes.getReader();
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      while (!(await reader.read()).done);
    },
  });
}

/** Writes until the child stops reading; why it stopped is in its own outcome. */
async function feed(
  child: Bun.Subprocess<"pipe", "pipe", "pipe">,
  bytes: ReadableStream<Uint8Array>,
): Promise<void> {
  const reader = bytes.getReader();
  let hasEnded = false;
  const cancelled = child.exited.then(() => {
    hasEnded = true;
    return reader.cancel();
  });
  cancelled.catch(() => {});
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || hasEnded) break;
      child.stdin.write(value);
      await child.stdin.flush();
    }
  } finally {
    await Promise.resolve(child.stdin.end()).catch(() => {});
  }
  await cancelled;
}

export interface RestoreOptions {
  readonly withPermissions: boolean;
}

/** Answers what the tool printed. */
async function pgRestore(
  options: readonly string[],
  environment: Record<string, string>,
  bytes: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const child = Bun.spawn(["pg_restore", ...options], {
    env: environment,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    signal,
  });
  const outcome = outcomeOf("pg_restore", child, signal);
  const feeding = feed(child, bytes).catch((error) => {
    child.kill();
    throw error;
  });
  const [printed, restored, fed] = await Promise.allSettled([
    new Response(child.stdout).text(),
    outcome,
    feeding,
  ]);
  if (restored.status === "rejected") throw restored.reason;
  if (fed.status === "rejected") throw fed.reason;
  if (printed.status === "rejected") throw printed.reason;
  return printed.value;
}

const RESTORE_OPTIONS = [
  "--no-owner",
  "--no-publications",
  "--no-subscriptions",
  "--no-password",
  "--exit-on-error",
  "--single-transaction",
];

/** Restores a custom-format dump in one transaction: all of it, or an error. */
export async function restoreDump(
  target: DumpTarget,
  bytes: ReadableStream<Uint8Array>,
  { withPermissions }: RestoreOptions,
  signal: AbortSignal,
): Promise<void> {
  const options = [
    `--dbname=${target.database}`,
    ...RESTORE_OPTIONS,
    ...(withPermissions ? [] : ["--no-privileges"]),
  ];
  await pgRestore(options, environmentOf(target), bytes, signal);
}

/** A line of `pg_restore --list` for a grant or a default privilege. */
const GRANT_LINE = /^\d+; \d+ \d+ (DEFAULT )?ACL /;
const RESTRICT_KEY_BYTES = 32;

/** The grants a dump holds, as SQL. Reads the dump twice, to its end each time, and connects to nothing. */
export async function grantsIn(
  open: () => Promise<ReadableStream<Uint8Array>>,
  signal: AbortSignal,
): Promise<string> {
  const read = async (...options: string[]) =>
    pgRestore(options, BASE_ENVIRONMENT, everyByteOf(await open()), signal);
  const list = await read("--list");
  const grants = list.split("\n").filter((line) => GRANT_LINE.test(line));
  if (grants.length === 0) return "";
  const folder = await mkdtemp(join(tmpdir(), "grants-"));
  try {
    const file = join(folder, "list");
    await writeFile(file, grants.join("\n"));
    /** Two lines are for `psql` alone. Only this key tells them from a line inside an object's name. */
    const key = randomBytes(RESTRICT_KEY_BYTES).toString("hex");
    const sql = await read(
      "--file=-",
      "--no-owner",
      `--restrict-key=${key}`,
      `--use-list=${file}`,
    );
    return sql
      .replace(`\\restrict ${key}\n`, "")
      .replace(`\\unrestrict ${key}\n`, "");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Copies one database into another without touching the disk. The dump's own failure is told before the restore's, which follows from it. */
export async function copyDatabase(
  dump: DumpStream,
  into: DumpTarget,
  options: RestoreOptions,
  signal: AbortSignal,
): Promise<void> {
  const [restored, dumped] = await Promise.allSettled([
    restoreDump(into, dump.bytes, options, signal),
    dump.finished,
  ]);
  const isEarlyStop =
    dumped.status === "rejected" && restored.status === "rejected";
  if (isEarlyStop && isBrokenPipe(dumped.reason)) throw restored.reason;
  if (dumped.status === "rejected") throw dumped.reason;
  if (restored.status === "rejected") throw restored.reason;
}

/** What `pg_dump` says when nobody reads it any more. */
const isBrokenPipe = (error: unknown): boolean =>
  error instanceof AppError &&
  /Broken pipe|could not write|pg_dump failed/.test(error.message);
