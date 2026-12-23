import { escapeIdentifier } from "pg";
import { OWN_SCHEMA } from "../product";
import type { Query } from "./manager-database";

/** Held to the end of the transaction, so servers starting together set up once. */
const LOCK = `select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('${OWN_SCHEMA}.setup', 0))`;

const WRITES =
  "'CREATE', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER', 'MAINTAIN'";

/** Every grant to another login that would let it write here. A `null` grantee is everyone. */
const FOREIGN_WRITES = `
  select distinct pg_get_userbyid(nullif(g.grantee, 0))::text as grantee from (
    select a.grantee, a.privilege_type, n.nspowner as owner
      from pg_namespace n cross join lateral aclexplode(n.nspacl) a
      where n.nspname = $1
    union all
    select a.grantee, a.privilege_type, c.relowner
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      cross join lateral aclexplode(c.relacl) a where n.nspname = $1
    union all
    select a.grantee, a.privilege_type, c.relowner
      from pg_attribute t join pg_class c on c.oid = t.attrelid
      join pg_namespace n on n.oid = c.relnamespace
      cross join lateral aclexplode(t.attacl) a where n.nspname = $1
  ) g where g.grantee <> g.owner and g.privilege_type in (${WRITES})`;

/** What a login could have left here to have this one run its code, or to answer in a table's place. */
const FOREIGN_OBJECTS = `
  select count(*)::int4 as objects from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = $1 and (
     c.relowner <> n.nspowner
     or c.relkind not in ('r', 'i', 'S')
     or c.relhasrules
     or c.relrowsecurity
     or exists (select 1 from pg_trigger t where t.tgrelid = c.oid and not t.tgisinternal))`;

/** The database's default privileges may give other logins every new table: takes the writing ones back. */
async function revokeForeignWrites(sql: Query): Promise<void> {
  for (const { grantee } of await sql.query(FOREIGN_WRITES, [OWN_SCHEMA])) {
    const role =
      grantee === null ? "public" : escapeIdentifier(String(grantee));
    await sql.query(
      `revoke create on schema "${OWN_SCHEMA}" from ${role} cascade`,
    );
    await sql.query(
      `revoke insert, update, delete, truncate, trigger, maintain
         on all tables in schema "${OWN_SCHEMA}" from ${role} cascade`,
    );
  }
}

export async function refuseOutsiders(sql: Query): Promise<void> {
  await revokeForeignWrites(sql);
  const writers = await sql.query(FOREIGN_WRITES, [OWN_SCHEMA]);
  const [row] = await sql.query(FOREIGN_OBJECTS, [OWN_SCHEMA]);
  if (writers.length === 0 && row?.objects === 0) return;
  throw new Error(
    `the schema "${OWN_SCHEMA}" holds something this server did not make, or another login may write in it: this server must have it alone`,
  );
}

/** Makes the schema, or proves it is this login's alone. Run it first in a transaction, on a connection with the pinned path. */
export async function claimOwnSchema(sql: Query): Promise<void> {
  await sql.query(LOCK);
  const [found] = await sql.query(
    `select pg_get_userbyid(nspowner) = current_user as is_ours
       from pg_namespace where nspname = $1`,
    [OWN_SCHEMA],
  );
  if (found === undefined) await sql.query(`create schema "${OWN_SCHEMA}"`);
  if (found?.is_ours === false) {
    throw new Error(`the schema "${OWN_SCHEMA}" belongs to another login`);
  }
  await refuseOutsiders(sql);
}
