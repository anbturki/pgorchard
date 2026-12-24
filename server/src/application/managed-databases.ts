import { closeAccess } from "../adapters/access";
import { foreignDefaults, foreignObject } from "../adapters/catalogue";
import {
  copyDatabase,
  type DumpOptions,
  type DumpStream,
  type DumpTarget,
  restoreDump,
  startDump,
} from "../adapters/dump-tools";
import { refuseMissingSchemas } from "../adapters/left-out-schemas";
import {
  openToLoader,
  refuseForeignHistory,
  takeOver,
} from "../adapters/loader";
import { headOf, setUpLedger } from "../adapters/migration-ledger";
import type { OwnerSession, OwnerSessions } from "../adapters/owner-sessions";
import type { ServerDatabases } from "../adapters/server-databases";
import { type AllowedReach, refuseServerReach } from "../adapters/server-reach";
import { AppError } from "../errors";
import { DATABASE_PREFIX, OWN_SCHEMA, SCRATCH_PREFIX } from "../product";

export interface ManagedDatabasesDeps {
  readonly server: ServerDatabases;
  readonly sessions: OwnerSessions;
  /** The owner's login, for the dump tools. */
  readonly targetOf: (database: string) => DumpTarget;
  /** The login that loads what may hold someone else's code. */
  readonly loaderTargetOf: (database: string) => DumpTarget;
  readonly newId: () => string;
  readonly excludedSchemas: readonly string[];
  readonly statementTimeoutMs: number;
  /** Other logins whose objects may be copied. */
  readonly trustedRoles: readonly string[];
  readonly reach: AllowedReach;
  /** For a database that could not be dropped after a failure. */
  readonly onLeftover: (error: unknown) => void;
}

export interface Load {
  /** Puts everything but the grants into the database. */
  readonly contents: (target: DumpTarget) => Promise<void>;
  /** The grants as SQL, which the owner runs, or `null` for a copy without them. */
  readonly grants: (() => Promise<string>) | null;
  /** From a server this one knows nothing about. */
  readonly isForeign: boolean;
}

const COPY_COMPRESSION = 0;
const DASHES = /-/g;

/** Copies of databases on the user's server: the steps that branches, restores, imports and trial runs share. */
export function createManagedDatabases(deps: ManagedDatabasesDeps) {
  const { server, sessions, targetOf, newId, excludedSchemas } = deps;
  const system = {
    path: "system",
    statementTimeoutMs: deps.statementTimeoutMs,
  } as const;

  const nameWith = (prefix: string) =>
    `${prefix}${newId().replace(DASHES, "")}`;

  const prepareHistory = (database: string): Promise<number> =>
    sessions.transaction(database, system, async (session) => {
      await setUpLedger(session);
      return headOf(session);
    });

  let lastLoad: Promise<unknown> = Promise.resolve();

  /** Loads share one login: code in one could end the session of another, and taking one over takes the login's rights in all. */
  function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const load = lastLoad.then(work);
    lastLoad = load.catch(() => {});
    return load;
  }

  /** Fills a new database and returns its migration version, or leaves none behind. */
  async function fill(
    database: string,
    like: string,
    work: () => Promise<void>,
  ): Promise<number> {
    try {
      await server.create(database, like);
      await work();
      const version = await prepareHistory(database);
      await server.copyAccess(like, database);
      return version;
    } catch (error) {
      await server.drop(database).catch(deps.onLeftover);
      throw error;
    }
  }

  const dumpOptions = (schemaOnly: boolean): DumpOptions => ({
    format: "custom",
    schemaOnly,
    withPermissions: true,
    compression: COPY_COMPRESSION,
    excludedSchemas,
  });

  async function refuseForeignDefaults(session: OwnerSession): Promise<void> {
    const role = await foreignDefaults(session, excludedSchemas);
    if (role === null) return;
    throw new AppError("untrusted_objects", {
      detail: `\`${role}\` has default privileges of its own in this database, which the owner could not restore. Take them back with \`alter default privileges for role\`; \`\\ddp\` in psql lists them.`,
    });
  }

  async function refuseForeignObjects(session: OwnerSession): Promise<void> {
    const found = await foreignObject(
      session,
      deps.trustedRoles,
      excludedSchemas,
    );
    if (found === null) return;
    const { schema, name, owner } = found;
    throw new AppError("untrusted_objects", {
      detail: `\`${schema}.${name}\` belongs to \`${owner}\`. In a copy it would belong to the owner of the database, and its code would run as that login. Change its owner, or trust the login in DATABASES_TRUSTED_ROLES.`,
    });
  }

  /** Dumps exactly what was checked: everything restored from a dump is owned, and so run, by the owner's login. */
  function dump(
    database: string,
    options: DumpOptions,
    signal: AbortSignal,
  ): Promise<DumpStream> {
    const { promise, resolve, reject } = Promise.withResolvers<DumpStream>();
    sessions
      .transaction(
        database,
        { ...system, isReadOnly: true, isSnapshot: true },
        async (session) => {
          await refuseForeignObjects(session);
          await refuseForeignDefaults(session);
          await refuseMissingSchemas(
            session,
            excludedSchemas,
            !options.schemaOnly,
          );
          const [row] = await session.rows(
            "select pg_export_snapshot() as snapshot",
          );
          const started = startDump(
            targetOf(database),
            { ...options, snapshot: String(row?.snapshot) },
            signal,
          );
          resolve(started);
          await started.finished.catch(() => {});
        },
      )
      .catch(reject);
    return promise;
  }

  /** A schema-only copy has an empty history table: its rows are carried over here. */
  async function copyHistory(from: string, to: string): Promise<void> {
    const history = await sessions.transaction(
      from,
      { ...system, isReadOnly: true },
      (session) =>
        session.rows(
          `select coalesce(json_agg(m), '[]')::text as entries from "${OWN_SCHEMA}"."migrations" m`,
        ),
    );
    await sessions.transaction(to, system, (session) =>
      session.rows(
        `insert into "${OWN_SCHEMA}"."migrations"
           select * from json_populate_recordset(null::"${OWN_SCHEMA}"."migrations", $1::json)`,
        [history[0]?.entries],
      ),
    );
  }

  return {
    newName: () => nameWith(DATABASE_PREFIX),

    prepareHistory,

    /** Copies `from` into the new database `to`, with the logins and settings of `from`. */
    copy(
      from: string,
      to: string,
      withRows: boolean,
      signal: AbortSignal,
    ): Promise<number> {
      return fill(to, from, async () => {
        await copyDatabase(
          await dump(from, dumpOptions(!withRows), signal),
          targetOf(to),
          { withPermissions: true },
          signal,
        );
        if (!withRows) await copyHistory(from, to);
      });
    },

    /** Fills the new database `to` from a dump, with the logins and settings of `like`. The loader fills it, and the owner then takes it over. */
    restore(
      to: string,
      like: string,
      { contents, grants, isForeign }: Load,
    ): Promise<number> {
      const loader = deps.loaderTargetOf(to);
      const work = async () => {
        await sessions.transaction(to, system, async (session) => {
          await refuseServerReach(session, deps.reach);
          await openToLoader(session, to, loader.user);
        });
        await contents(loader);
        const access = grants === null ? null : await grants();
        await sessions.transaction(to, system, async (session) => {
          await takeOver(session, loader.user);
          if (isForeign) await refuseForeignHistory(session);
          if (access === null) await closeAccess(session);
          else await session.rows(access);
        });
      };
      return oneAtATime(() => fill(to, like, work));
    },

    /** Runs the work on an empty copy of the schema, dropped afterwards. */
    async withScratch<T>(
      from: string,
      signal: AbortSignal,
      work: (database: string) => Promise<T>,
    ): Promise<T> {
      const scratch = nameWith(SCRATCH_PREFIX);
      try {
        await server.create(scratch, from);
        await copyDatabase(
          await dump(from, dumpOptions(true), signal),
          targetOf(scratch),
          { withPermissions: true },
          signal,
        );
        return await work(scratch);
      } finally {
        await server.drop(scratch).catch(deps.onLeftover);
      }
    },

    dump,

    restoreInto: restoreDump,
  };
}

export type ManagedDatabases = ReturnType<typeof createManagedDatabases>;
