import { escapeIdentifier } from "pg";
import { z } from "zod";
import { AppError } from "../errors";
import { SCRATCH_PREFIX } from "../product";
import type { ManagerDatabase, Query } from "./manager-database";
import { sqlStateOf } from "./postgres-failure";
import { HOST_ROLES } from "./server-reach";

const MIN_SERVER_VERSION = 170_000;
const OBJECT_IN_USE = "55006";
const END_SESSIONS_EVERY_MS = 200;
const SCRATCH_NAME = new RegExp(`^${SCRATCH_PREFIX}[0-9a-f]{32}$`);
const HEX_TIME_LENGTH = 12;
const HEX = 16;

const shapeSchema = z.object({
  encoding: z.string(),
  collate: z.string(),
  ctype: z.string(),
  provider: z.enum(["b", "c", "i"]),
  locale: z.string().nullable(),
  icu_rules: z.string().nullable(),
});

const PROVIDERS = { b: "builtin", c: "libc", i: "icu" } as const;

async function shapeOf(sql: Query, database: string) {
  const [row] = await sql.query(
    `select pg_encoding_to_char(encoding)::text as encoding, datcollate as collate,
       datctype as ctype, datlocprovider::text as provider, datlocale as locale,
       daticurules as icu_rules
     from pg_database where datname = $1`,
    [database],
  );
  return shapeSchema.parse(row);
}

/** Only what CREATE DATABASE takes; it has no parameters, so each value is quoted by Postgres. */
async function quoted(sql: Query, text: string): Promise<string> {
  const [row] = await sql.query("select quote_literal($1::text) as value", [
    text,
  ]);
  return z.object({ value: z.string() }).parse(row).value;
}

const grantSchema = z.object({
  role: z.string().nullable(),
  privilege: z.enum(["CREATE", "CONNECT", "TEMPORARY"]),
  grantable: z.boolean(),
});
const settingSchema = z.object({ name: z.string(), value: z.string() });

/** The time in a scratch database's name, which ends in a version 7 UUID without its dashes. */
const startedAt = (name: string): number =>
  Number.parseInt(
    name.slice(SCRATCH_PREFIX.length, SCRATCH_PREFIX.length + HEX_TIME_LENGTH),
    HEX,
  );

/** Makes, renames and drops databases, as the manager. It never connects to one it manages, so nothing inside them runs as this login. */
export function createServerDatabases(
  manager: ManagerDatabase,
  { owner, loader }: { readonly owner: string; readonly loader: string },
  onSettingSkipped: (name: string) => void,
) {
  async function copyGrants(from: string, to: string): Promise<void> {
    const rows = await manager.query(
      `select case when a.grantee = 0 then null else pg_get_userbyid(a.grantee)::text end as role,
         a.privilege_type as privilege, a.is_grantable as grantable
       from pg_database d
       cross join lateral aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
       where d.datname = $1 and a.grantee <> d.datdba`,
      [from],
    );
    const target = escapeIdentifier(to);
    await manager.transaction(async (sql) => {
      await sql.query(`revoke all on database ${target} from public`);
      for (const grant of z.array(grantSchema).parse(rows)) {
        const role =
          grant.role === null ? "public" : escapeIdentifier(grant.role);
        const option = grant.grantable ? " with grant option" : "";
        await sql.query(
          `grant ${grant.privilege} on database ${target} to ${role}${option}`,
        );
      }
    });
  }

  /** Each setting is set here first and then taken over, so Postgres reads its value and not this code. One this login may not set is left out. */
  async function copySettings(from: string, to: string): Promise<void> {
    const rows = await manager.query(
      `select split_part(s, '=', 1) as name, substr(s, strpos(s, '=') + 1) as value
       from pg_db_role_setting r join pg_database d on d.oid = r.setdatabase
       cross join lateral unnest(r.setconfig) s
       where d.datname = $1 and r.setrole = 0`,
      [from],
    );
    for (const { name, value } of z.array(settingSchema).parse(rows)) {
      const parameter = name.split(".").map(escapeIdentifier).join(".");
      await manager
        .transaction(async (sql) => {
          await sql.query("select pg_catalog.set_config($1, $2, true)", [
            name,
            value,
          ]);
          await sql.query(
            `alter database ${escapeIdentifier(to)} set ${parameter} from current`,
          );
        })
        .catch(() => onSettingSkipped(name));
    }
  }

  /** Until the work ends. The manager may not end a superuser's session. */
  async function endingSessions<T>(
    databases: readonly string[],
    work: () => Promise<T>,
  ): Promise<T> {
    const end = () =>
      manager
        .query(
          `select pg_terminate_backend(a.pid) from pg_stat_activity a
             join pg_roles r on r.oid = a.usesysid
            where a.datname = any($1::text[]) and not r.rolsuper`,
          [databases],
        )
        .catch(() => {});
    await end();
    const timer = setInterval(end, END_SESSIONS_EVERY_MS);
    try {
      return await work();
    } finally {
      clearInterval(timer);
    }
  }

  const drop = (database: string) =>
    manager
      .query(
        `drop database if exists ${escapeIdentifier(database)} with (force)`,
      )
      .then(() => {});

  return {
    drop,

    /** Refuses a server or a login this product would not be safe or able to run with. */
    async check(main: string, allowSuperuser: boolean): Promise<void> {
      const [row] = await manager.query(
        `select current_setting('server_version_num')::int4 >= $3 as is_supported,
           (select pg_get_userbyid(datdba) = $2 from pg_database where datname = $1) as is_owned,
           (select rolsuper from pg_roles where rolname = current_user) as is_superuser,
           exists (select 1 from pg_roles r cross join unnest(array[$2, $5, current_user::text]) login
             where (r.rolsuper or r.rolname = any($4::text[]))
               and pg_has_role(login::name, r.oid, 'MEMBER')) as reaches_host,
           (select rolcreatedb from pg_roles where rolname = current_user) as can_create,
           pg_has_role(current_user, $2, 'SET') as is_member,
           pg_has_role($2, current_user, 'MEMBER') as owner_manages,
           pg_has_role($2, $5, 'SET') and pg_has_role($2, $5, 'USAGE') as takes_over,
           (select rolcanlogin and not (rolcreatedb or rolcreaterole or rolreplication or rolbypassrls)
                and not exists (select 1 from pg_auth_members m where m.member = pg_roles.oid)
                and not exists (select 1 from pg_db_role_setting s where s.setrole = pg_roles.oid)
              from pg_roles where rolname = $5) as is_plain_loader`,
        [main, owner, MIN_SERVER_VERSION, HOST_ROLES, loader],
      );
      const isSuperuser = row?.is_superuser === true;
      const problems = [
        row?.is_supported !== true && "PostgreSQL 17 or later is needed",
        row?.is_owned !== true &&
          `the database "${main}" must exist and belong to "${owner}"`,
        row?.reaches_host !== false &&
          !allowSuperuser &&
          "a login is a superuser, or a member of a role that reads files or runs programs on the database host, and so could every caller of the SQL call: use a role of its own",
        !isSuperuser &&
          row?.can_create !== true &&
          "the manager login needs CREATEDB",
        !isSuperuser &&
          row?.is_member !== true &&
          `the manager login must be granted "${owner}"`,
        row?.owner_manages !== false &&
          !allowSuperuser &&
          `"${owner}" is a member of the manager login, so a caller's SQL could make and drop databases: revoke that`,
        row?.is_plain_loader !== true &&
          `the loader login "${loader}" must exist, and have no setting, no right such as CREATEDB and no membership in any role`,
        row?.takes_over !== true && `"${owner}" must be granted "${loader}"`,
      ].filter((problem) => typeof problem === "string");
      if (problems.length > 0) throw new Error(problems.join("; "));
    },

    /** Empty, with the encoding and locale of `like`, and closed to everyone but its owner until `copyAccess`. */
    async create(database: string, like: string): Promise<void> {
      const shape = await shapeOf(manager, like);
      const provider = PROVIDERS[shape.provider];
      const options = [
        `encoding ${await quoted(manager, shape.encoding)}`,
        `lc_collate ${await quoted(manager, shape.collate)}`,
        `lc_ctype ${await quoted(manager, shape.ctype)}`,
        `locale_provider ${provider}`,
      ];
      if (shape.locale !== null && provider !== "libc") {
        options.push(
          `${provider}_locale ${await quoted(manager, shape.locale)}`,
        );
      }
      if (shape.icu_rules !== null) {
        options.push(`icu_rules ${await quoted(manager, shape.icu_rules)}`);
      }
      const name = escapeIdentifier(database);
      await manager.query(
        `create database ${name} owner ${escapeIdentifier(owner)} template template0 ${options.join(" ")}`,
      );
      await manager.query(`revoke all on database ${name} from public`);
    },

    /** Lets the same logins connect, with the same settings. */
    async copyAccess(from: string, to: string): Promise<void> {
      await copyGrants(from, to);
      await copySettings(from, to);
    },

    /** Gives `database` the name `main` has, and `main` the name `aside`, in the caller's transaction together with `alongside`. Sessions on both are ended. */
    async swap(
      names: {
        readonly main: string;
        readonly database: string;
        readonly aside: string;
      },
      alongside: (sql: Query) => Promise<void>,
    ): Promise<void> {
      const [main, database, aside] = [
        names.main,
        names.database,
        names.aside,
      ].map(escapeIdentifier);
      await endingSessions([names.main, names.database], () =>
        manager.transaction(async (sql) => {
          await alongside(sql);
          await sql.query(`alter database ${main} rename to ${aside}`);
          await sql.query(`alter database ${database} rename to ${main}`);
        }),
      ).catch((cause) => {
        if (sqlStateOf(cause) !== OBJECT_IN_USE) throw cause;
        throw new AppError("database_in_use", { cause });
      });
    },

    /** Those a stopped server left behind. */
    async dropOldScratch(olderThanMs: number): Promise<number> {
      const rows = await manager.query(
        `select datname::text as name from pg_database
          where starts_with(datname::text, $1) and pg_get_userbyid(datdba) = $2`,
        [SCRATCH_PREFIX, owner],
      );
      const names = z
        .array(z.object({ name: z.string() }))
        .parse(rows)
        .map((row) => row.name)
        .filter((name) => SCRATCH_NAME.test(name))
        .filter((name) => Date.now() - startedAt(name) > olderThanMs);
      for (const name of names) await drop(name);
      return names.length;
    },
  };
}

export type ServerDatabases = ReturnType<typeof createServerDatabases>;
