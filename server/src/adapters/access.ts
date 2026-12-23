import { z } from "zod";
import { AppError } from "../errors";
import type { OwnerSession } from "./owner-sessions";

/**
 * Rights of anyone else on what this login owns. Members of an extension are
 * not left out: whoever loaded the database could have put its own code among
 * them. Everyone may use a new type, which opens nothing.
 */
const OTHERS_RIGHTS = `
  with me as (select oid from pg_roles where rolname = current_user),
  granted as (
    select 'schema ' || quote_ident(o.nspname) as object, a.grantee
      from pg_namespace o cross join lateral aclexplode(o.nspacl) a
      where (o.nspowner = (select oid from me) or o.nspname = 'public') and a.grantee <> o.nspowner
        and not (o.nspname = 'public' and a.grantee = 0 and a.privilege_type = 'USAGE' and not a.is_grantable)
    union all
    select 'table ' || o.oid::regclass, a.grantee
      from pg_class o cross join lateral aclexplode(o.relacl) a
      where o.relowner = (select oid from me) and a.grantee <> o.relowner
    union all
    select 'table ' || o.oid::regclass, a.grantee
      from pg_class o join pg_attribute t on t.attrelid = o.oid cross join lateral aclexplode(t.attacl) a
      where o.relowner = (select oid from me) and a.grantee <> o.relowner
    union all
    select 'routine ' || o.oid::regprocedure, a.grantee
      from pg_proc o cross join lateral aclexplode(coalesce(o.proacl, acldefault('f', o.proowner))) a
      where o.proowner = (select oid from me) and a.grantee <> o.proowner
    union all
    select 'type ' || o.oid::regtype, a.grantee
      from pg_type o cross join lateral aclexplode(o.typacl) a
      where o.typowner = (select oid from me) and a.grantee not in (0, o.typowner)
    union all
    select 'large object ' || o.oid, a.grantee
      from pg_largeobject_metadata o cross join lateral aclexplode(o.lomacl) a
      where o.lomowner = (select oid from me) and a.grantee <> o.lomowner
  )
  select distinct object, case when grantee = 0 then 'public' else quote_ident(pg_get_userbyid(grantee)) end as role
    from granted order by 1, 2`;

const rightsSchema = z.array(
  z.object({ object: z.string(), role: z.string() }),
);

/** Leaves the owner alone with what is in the database, as a copy without its grants must. */
export async function closeAccess(session: OwnerSession): Promise<void> {
  const rights = async () =>
    rightsSchema.parse(await session.rows(OTHERS_RIGHTS));
  for (const { object, role } of await rights()) {
    await session.rows(`revoke all on ${object} from ${role} cascade`);
  }
  await session.rows("grant usage on schema public to public");
  const [left] = await rights();
  if (left === undefined) return;
  throw new AppError("untrusted_objects", {
    detail: `The right of \`${left.role}\` on ${left.object} could not be taken back.`,
  });
}
