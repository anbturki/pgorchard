import { AppError } from "../errors";
import type { OwnerSession } from "./owner-sessions";

/** What the operator accepts that a caller's SQL can reach. */
export interface AllowedReach {
  /** Files and programs on the database host, and with them everything else. */
  readonly host: boolean;
  /** Other databases, on this server or another. */
  readonly databases: boolean;
}

/** Roles of Postgres's own that read files or run programs on the host. */
export const HOST_ROLES = [
  "pg_execute_server_program",
  "pg_read_server_files",
  "pg_write_server_files",
];

const SUBSCRIBER_ROLE = "pg_create_subscription";

const HOST_FUNCTIONS = [
  "pg_read_file",
  "pg_read_binary_file",
  "pg_stat_file",
  "pg_ls_dir",
  "lo_import",
  "lo_export",
  "pg_file_write",
  "pg_file_rename",
  "pg_file_unlink",
];

const REACHING_EXTENSIONS = ["dblink", "file_fdw", "postgres_fdw"];

/**
 * Read on the system path. `r` holds every role the login belongs to, however:
 * one it does not inherit from is a `set role` away. The login is the session's,
 * because a script may have changed the current one.
 */
const REACHED = `
  with r as (select oid, rolname, rolsuper from pg_roles where pg_has_role(session_user, oid, 'MEMBER'))
  select case when rolname = $4 then 'databases' else 'host' end as reach, 'the rights of the role ' || rolname as name from r
   where rolsuper or rolname = any($3::text[]) or rolname = $4
  union all
  select 'host', p.oid::regprocedure::text as name from pg_proc p
   where p.proname = any($1::text[]) and p.prolang in (select oid from pg_language where lanname in ('internal', 'c'))
     and exists (select 1 from r where has_function_privilege(r.oid, p.oid, 'EXECUTE'))
  union all
  select 'databases', p.oid::regprocedure::text from pg_proc p
   where p.probin like '%dblink%' and exists (select 1 from r where has_function_privilege(r.oid, p.oid, 'EXECUTE'))
  union all
  select 'databases', 'the foreign data wrapper ' || w.fdwname from pg_foreign_data_wrapper w
   where exists (select 1 from r where has_foreign_data_wrapper_privilege(r.oid, w.oid, 'USAGE'))
  union all
  select 'databases', 'the foreign server ' || s.srvname from pg_foreign_server s
   where exists (select 1 from r where has_server_privilege(r.oid, s.oid, 'USAGE'))
  union all
  select 'databases', 'the foreign table ' || f.ftrelid::regclass from pg_foreign_table f
   where exists (select 1 from r where has_any_column_privilege(r.oid, f.ftrelid, 'SELECT, INSERT, UPDATE')
      or has_table_privilege(r.oid, f.ftrelid, 'DELETE'))
  union all
  select distinct 'databases', 'the extension ' || e.name || ', which this server lets it create' from pg_available_extension_versions e
   where e.name = any($2::text[]) and e.trusted
  order by 1, 2`;

const VARIABLES = {
  host: "DATABASES_ALLOW_SUPERUSER",
  databases: "DATABASES_ALLOW_DBLINK",
} as const;

/** Refuses to run a caller's SQL as an owner who could leave the database with it. */
export async function refuseServerReach(
  session: OwnerSession,
  allowed: AllowedReach,
): Promise<void> {
  if (allowed.host) return;
  const rows = await session.rows(REACHED, [
    HOST_FUNCTIONS,
    REACHING_EXTENSIONS,
    HOST_ROLES,
    SUBSCRIBER_ROLE,
  ]);
  const found = rows.find(
    ({ reach }) => reach === "host" || !allowed.databases,
  );
  if (found === undefined) return;
  const variable =
    found.reach === "host" ? VARIABLES.host : VARIABLES.databases;
  throw new AppError("owner_reaches_server", {
    detail: `The owner of this database may use ${found.name}, so SQL could reach outside the database. Take that right back, or accept it with ${variable}.`,
  });
}
