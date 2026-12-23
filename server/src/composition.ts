import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createKeyCheck } from "./adapters/api-keys";
import { createDiskBackupFiles } from "./adapters/disk-backup-files";
import type { DumpTarget } from "./adapters/dump-tools";
import { createManagerDatabase } from "./adapters/manager-database";
import { setUpManagerDatabase } from "./adapters/manager-setup";
import { createOperationLog } from "./adapters/operation-log";
import { createOwnerSessions } from "./adapters/owner-sessions";
import { type Endpoint, endpointOf } from "./adapters/postgres-endpoint";
import { createS3BackupFiles } from "./adapters/s3-backup-files";
import {
  createServerDatabases,
  type ServerDatabases,
} from "./adapters/server-databases";
import { createStore, type Store } from "./adapters/store";
import type { BackupFiles } from "./application/backup-files";
import { createBackups } from "./application/backups";
import { createBranches } from "./application/branches";
import {
  createManagedDatabases,
  type ManagedDatabases,
} from "./application/managed-databases";
import { createMigrations } from "./application/migrations";
import { createOperations } from "./application/operations";
import { createRows } from "./application/rows";
import type { ServerConfig } from "./env";
import { AppError } from "./errors";
import { createHandler } from "./http/handler";
import { failureOf, type Logger } from "./logger";

const MIGRATIONS = join(import.meta.dir, "../migrations");
const TIDY_INTERVAL_MS = 30_000;
const SCRATCH_LIFETIME_MS = 3_600_000;

const newId = () => Bun.randomUUIDv7();

async function endpointsOf(config: ServerConfig) {
  const caFile = config.CA_FILE ?? null;
  const settings = {
    caFile,
    ca: caFile === null ? null : await readFile(caFile, "utf8"),
    plaintextHosts: config.PLAINTEXT_HOSTS,
  };
  const owner = endpointOf(config.OWNER_URL, settings);
  const manager = endpointOf(config.MANAGER_URL, settings);
  const loader = endpointOf(config.LOADER_URL, settings);
  const isOneServer = [manager, loader].every(
    ({ endpoint }) =>
      endpoint.host === owner.endpoint.host &&
      endpoint.port === owner.endpoint.port,
  );
  if (!isOneServer) {
    throw new Error("the three database URLs must name the same server");
  }
  if (owner.database === manager.database) {
    throw new Error("the manager needs a database of its own");
  }
  const logins = [owner, manager, loader].map(({ endpoint }) => endpoint.user);
  if (new Set(logins).size !== logins.length) {
    throw new Error("the owner, manager and loader must be different logins");
  }
  return { owner, manager, loader };
}

function backupFilesOf(config: ServerConfig): BackupFiles {
  if (config.BACKUP_STORE === "disk") {
    return createDiskBackupFiles(config.BACKUP_DIR);
  }
  return createS3BackupFiles({
    bucket: config.S3_BUCKET ?? "",
    region: config.S3_REGION,
    endpoint: config.S3_ENDPOINT,
    prefix: config.S3_PREFIX,
    accessKeyId: config.S3_ACCESS_KEY_ID,
    secretAccessKey: config.S3_SECRET_ACCESS_KEY,
  });
}

const targetsOf =
  (endpoint: Endpoint) =>
  (database: string): DumpTarget => ({
    host: endpoint.host,
    address: null,
    port: endpoint.port,
    user: endpoint.user,
    password: endpoint.password,
    database,
    tls: endpoint.isPlaintext ? "off" : "verify",
    caFile: endpoint.caFile,
  });

async function prepareMain(
  store: Store,
  databases: ManagedDatabases,
  database: string,
): Promise<void> {
  const main = await store.ensureMain(newId(), database);
  if (main.database !== database) {
    throw new Error(
      `this manager database belongs to "${main.database}", not to "${database}"`,
    );
  }
  await databases.prepareHistory(database);
}

const INTERRUPTED = new AppError("interrupted");

function startTidying(
  log: ReturnType<typeof createOperationLog>,
  server: ServerDatabases,
  logger: Logger,
) {
  const tidy = async () => {
    const { code, message } = INTERRUPTED;
    const lost = await log.endLost({ code, detail: message });
    const scratch = await server.dropOldScratch(SCRATCH_LIFETIME_MS);
    if (lost + scratch > 0) logger.warn({ lost, scratch }, "tidied up");
  };
  const run = () =>
    void tidy().catch((error) =>
      logger.error(failureOf(error), "tidying up failed"),
    );
  run();
  return setInterval(run, TIDY_INTERVAL_MS);
}

function servicesOf(
  config: ServerConfig,
  logger: Logger,
  endpoints: Awaited<ReturnType<typeof endpointsOf>>,
) {
  const { owner, manager, loader } = endpoints;
  const managerDatabase = createManagerDatabase(
    manager.endpoint,
    manager.database,
    (error) =>
      logger.error(failureOf(error), "idle database connection failed"),
  );
  const store = createStore(managerDatabase);
  const server = createServerDatabases(
    managerDatabase,
    { owner: owner.endpoint.user, loader: loader.endpoint.user },
    (setting) => logger.warn({ setting }, "database setting not copied"),
  );
  const sessions = createOwnerSessions(owner.endpoint);
  const statementTimeoutMs = config.STATEMENT_TIMEOUT_MS;
  const excludedSchemas = config.EXCLUDE_SCHEMAS;
  const reach = {
    host: config.ALLOW_SUPERUSER,
    databases: config.ALLOW_DBLINK,
  };
  const databases = createManagedDatabases({
    server,
    sessions,
    targetOf: targetsOf(owner.endpoint),
    loaderTargetOf: targetsOf(loader.endpoint),
    newId,
    excludedSchemas,
    trustedRoles: config.TRUSTED_ROLES,
    statementTimeoutMs,
    reach,
    onLeftover: (error) =>
      logger.error(failureOf(error), "a database could not be dropped"),
  });
  const log = createOperationLog(managerDatabase, config.MAX_OPERATIONS);
  const operations = createOperations({
    log,
    newId,
    timeoutMs: config.COPY_TIMEOUT_MS,
    onError: (error, operationId) =>
      logger.error({ operationId, ...failureOf(error) }, "operation failed"),
  });
  const files = backupFilesOf(config);
  const shared = { store, server, databases, sessions, operations, newId };
  const limits = {
    statementTimeoutMs,
    lockTimeoutMs: config.LOCK_TIMEOUT_MS,
    excludedSchemas,
    reach,
  };
  return {
    ...shared,
    managerDatabase,
    log,
    files,
    branches: createBranches({ ...shared, ...limits }),
    migrations: createMigrations({
      ...shared,
      ...limits,
      migrationTimeoutMs: config.MIGRATION_TIMEOUT_MS,
    }),
    backups: createBackups({
      ...shared,
      files,
      excludedSchemas,
      importPrivateHosts: config.IMPORT_PRIVATE_HOSTS,
    }),
    rows: createRows({
      ...shared,
      ...limits,
      maxSessions: config.MAX_SESSIONS,
    }),
  };
}

/** Sets both databases up and answers the handler; the only place adapters are chosen. */
export async function startServer(config: ServerConfig, logger: Logger) {
  const endpoints = await endpointsOf(config);
  const services = servicesOf(config, logger, endpoints);
  const { managerDatabase, server, store, databases, files } = services;
  const main = endpoints.owner.database;
  await server.check(main, config.ALLOW_SUPERUSER);
  await setUpManagerDatabase(managerDatabase, MIGRATIONS);
  await prepareMain(store, databases, main);
  await files.check();
  const tidying = startTidying(services.log, server, logger);

  return {
    handle: createHandler({
      ...services,
      logger,
      accessOf: createKeyCheck(config.ADMIN_KEY, config.READ_KEY),
      maxRequestBytes: config.MAX_REQUEST_BYTES,
    }),
    /** Gives running operations the grace time, then ends them. */
    async close(): Promise<void> {
      clearInterval(tidying);
      await services.operations.close(config.SHUTDOWN_TIMEOUT_MS);
      await managerDatabase.close();
    },
  };
}
