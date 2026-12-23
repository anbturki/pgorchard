import { createHash } from "node:crypto";
import type {
  Backup,
  ImportInput,
  Operation,
  RestoreInput,
} from "../../../client/src/types";
import {
  copyDatabase,
  type DumpOptions,
  type DumpTarget,
  grantsIn,
  startDump,
} from "../adapters/dump-tools";
import { importAddress } from "../adapters/import-address";
import { bareHost, readPostgresUrl } from "../adapters/postgres-endpoint";
import type { NewBranch, Store } from "../adapters/store";
import { type ExportFormat, MAIN_BRANCH } from "../constants";
import { AppError, found } from "../errors";
import { OWN_SCHEMA } from "../product";
import type { BackupFiles } from "./backup-files";
import { heldBranch, readyBranch } from "./branches";
import { requireConfirmation } from "./confirmation";
import type { Load, ManagedDatabases } from "./managed-databases";
import type { Operations } from "./operations";

export interface BackupsDeps {
  readonly store: Store;
  readonly databases: ManagedDatabases;
  readonly operations: Operations;
  readonly files: BackupFiles;
  readonly newId: () => string;
  readonly excludedSchemas: readonly string[];
  readonly importPrivateHosts: readonly string[];
}

const BACKUP_COMPRESSION = 6;

/** Passes the bytes on, counting and hashing them. */
function measured(bytes: ReadableStream<Uint8Array>) {
  const hash = createHash("sha256");
  let size = 0;
  const passed = bytes.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        hash.update(chunk);
        size += chunk.byteLength;
        controller.enqueue(chunk);
      },
    }),
  );
  return {
    bytes: passed,
    /** Once the stream has ended. */
    result: () => ({ bytes: size, sha256: hash.digest("hex") }),
  };
}

const importOptions = ({ schemas }: ImportInput): DumpOptions => ({
  format: "custom",
  schemaOnly: false,
  withPermissions: false,
  compression: BACKUP_COMPRESSION,
  onlySchemas: schemas,
  excludedSchemas: [OWN_SCHEMA],
});

const drained = async (bytes: ReadableStream<Uint8Array>): Promise<void> => {
  for await (const _ of bytes);
};

export function createBackups(deps: BackupsDeps) {
  const { store, databases, operations, files, newId } = deps;

  async function readyBackup(id: string): Promise<Backup> {
    const backup = found(await store.backup(id), "backup_not_found");
    if (backup.state !== "ready") throw new AppError("backup_not_ready");
    return backup;
  }

  const bytesOf = async (id: string) =>
    found(await files.read(id), "backup_damaged");

  /** Reads the stored file to its end. */
  async function refuseChanged(id: string, sha256: string | null) {
    const file = measured(await bytesOf(id));
    await drained(file.bytes);
    if (file.result().sha256 !== sha256) throw new AppError("backup_damaged");
  }

  /** The file is read to its end and compared before Postgres is given any of it, and compared again as it goes in. */
  function loadOf(
    { id, sha256 }: Backup,
    withPermissions: boolean,
    signal: AbortSignal,
  ): Load {
    const readings: ReturnType<typeof measured>[] = [];
    const open = async () => {
      const reading = measured(await bytesOf(id));
      readings.push(reading);
      return reading.bytes;
    };
    const refuseChangedReading = () => {
      const isSame = readings.every((r) => r.result().sha256 === sha256);
      readings.length = 0;
      if (!isSame) throw new AppError("backup_damaged");
    };
    const contents = async (target: DumpTarget) => {
      await refuseChanged(id, sha256);
      const options = { withPermissions: false };
      await databases.restoreInto(target, await open(), options, signal);
      refuseChangedReading();
    };
    const grants = async () => {
      const sql = await grantsIn(open, signal);
      refuseChangedReading();
      return sql;
    };
    return {
      contents,
      grants: withPermissions ? grants : null,
      isForeign: false,
    };
  }

  /** A new branch without a parent, filled by `fill`. */
  function startBranch(
    kind: "restore_backup" | "import_database",
    branch: Pick<NewBranch, "name" | "origin" | "data">,
    backupId: string | null,
    loadWith: (signal: AbortSignal) => Load,
  ): Promise<Operation> {
    const id = newId();
    const database = databases.newName();
    return operations.start(
      {
        kind,
        branch: branch.name,
        backupId,
        proposalId: null,
        reads: [],
        writes: [id],
        newBranch: { ...branch, id, database, parentId: null },
      },
      async ({ signal }) => {
        const main = await readyBranch(store, MAIN_BRANCH);
        const version = await databases.restore(
          database,
          main.database,
          loadWith(signal),
        );
        await store.setForkVersion(id, version);
      },
    );
  }

  return {
    async create(branchName: string): Promise<Operation> {
      const branch = await readyBranch(store, branchName);
      const id = newId();
      return operations.start(
        {
          kind: "create_backup",
          branch: branch.name,
          backupId: id,
          proposalId: null,
          reads: [branch.id],
          writes: [],
          newBackup: { id, branch: branch.name, data: branch.data },
        },
        async ({ signal }) => {
          const { database } = await heldBranch(store, branch);
          const dump = await databases.dump(
            database,
            backupOptions(deps),
            signal,
          );
          const passing = measured(dump.bytes);
          try {
            await files.write(id, passing.bytes);
            await dump.finished;
            const written = passing.result();
            await refuseChanged(id, written.sha256);
            await store.describeBackup(id, written);
          } catch (error) {
            await files.remove(id).catch(() => {});
            throw error;
          }
        },
      );
    },

    async remove(id: string, confirm: string | null): Promise<Operation> {
      const backup = found(await store.backup(id), "backup_not_found");
      if (backup.state === "creating") throw new AppError("backup_not_ready");
      requireConfirmation(confirm, id, "deletes the backup");
      return operations.start(
        {
          kind: "delete_backup",
          branch: backup.branch,
          backupId: id,
          proposalId: null,
          reads: [],
          writes: [],
        },
        async () => {
          await files.remove(id);
          await store.deleteBackup(id);
        },
      );
    },

    async restore(id: string, input: RestoreInput): Promise<Operation> {
      const backup = await readyBackup(id);
      const withPermissions = input.permissions ?? true;
      return startBranch(
        "restore_backup",
        { name: input.name, origin: "backup", data: backup.data },
        id,
        (signal) => loadOf(backup, withPermissions, signal),
      );
    },

    async file(id: string): Promise<ReadableStream<Uint8Array>> {
      await readyBackup(id);
      return bytesOf(id);
    },

    /** Copies a database from another server. The address is looked up and checked here, and dialled as it was checked. */
    async import(input: ImportInput): Promise<Operation> {
      const source = readPostgresUrl(input.source_url);
      if (source === null) {
        throw new AppError("invalid_request", {
          param: "source_url",
          detail:
            "`source_url` is postgres://user:password@host:port/database, without a query.",
        });
      }
      const address = await importAddress(
        source.host,
        source.port,
        deps.importPrivateHosts,
      );
      const from: DumpTarget = {
        ...source,
        host: bareHost(source.host),
        address,
        tls: input.tls ?? "verify",
        caFile: null,
      };
      return startBranch(
        "import_database",
        { name: input.name, origin: "import", data: true },
        null,
        (signal) => ({
          contents: (target) => {
            const dump = startDump(from, importOptions(input), signal);
            const options = { withPermissions: false };
            return copyDatabase(dump, target, options, signal);
          },
          grants: null,
          isForeign: true,
        }),
      );
    },

    /** The stream breaks off when the dump fails, so a client never takes part of one for the whole. */
    async export(
      branchName: string,
      format: ExportFormat,
      schemaOnly: boolean,
      signal: AbortSignal,
    ): Promise<ReadableStream<Uint8Array>> {
      const { database } = await readyBranch(store, branchName);
      const dump = await databases.dump(
        database,
        {
          ...backupOptions(deps),
          format: format === "sql" ? "plain" : "custom",
          schemaOnly,
        },
        signal,
      );
      return dump.bytes.pipeThrough(
        new TransformStream({ flush: () => dump.finished }),
      );
    },
  };
}

const backupOptions = ({ excludedSchemas }: BackupsDeps): DumpOptions => ({
  format: "custom",
  schemaOnly: false,
  withPermissions: true,
  compression: BACKUP_COMPRESSION,
  excludedSchemas,
});

export type Backups = ReturnType<typeof createBackups>;
