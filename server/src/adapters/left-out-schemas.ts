import { z } from "zod";
import { AppError } from "../errors";
import type { OwnerSession } from "./owner-sessions";

/**
 * The schema of everything a dump holds, and the table or view it is part of.
 * One without a schema is dumped whatever is left out. Classes that no dump
 * here holds, such as publications, are not listed.
 */
const PLACED = `
  select 'pg_namespace'::regclass::oid, oid, oid, null::oid from pg_namespace
  union all select 'pg_class'::regclass, oid, relnamespace, oid from pg_class
  union all select 'pg_attrdef'::regclass, f.oid, c.relnamespace, c.oid from pg_attrdef f join pg_class c on c.oid = f.adrelid
  union all select 'pg_trigger'::regclass, t.oid, c.relnamespace, c.oid from pg_trigger t join pg_class c on c.oid = t.tgrelid where not t.tgisinternal
  union all select 'pg_rewrite'::regclass, w.oid, c.relnamespace, c.oid from pg_rewrite w join pg_class c on c.oid = w.ev_class
  union all select 'pg_policy'::regclass, p.oid, c.relnamespace, c.oid from pg_policy p join pg_class c on c.oid = p.polrelid
  union all select 'pg_constraint'::regclass, oid, connamespace, nullif(conrelid, 0) from pg_constraint where conparentid = 0
  union all select 'pg_statistic_ext'::regclass, oid, stxnamespace, stxrelid from pg_statistic_ext
  union all select 'pg_proc'::regclass, oid, pronamespace, null from pg_proc
  union all select 'pg_type'::regclass, oid, typnamespace, null from pg_type
  union all select 'pg_operator'::regclass, oid, oprnamespace, null from pg_operator
  union all select 'pg_opclass'::regclass, oid, opcnamespace, null from pg_opclass
  union all select 'pg_opfamily'::regclass, oid, opfnamespace, null from pg_opfamily
  union all select 'pg_amop'::regclass, o.oid, f.opfnamespace, null from pg_amop o join pg_opfamily f on f.oid = o.amopfamily
  union all select 'pg_amproc'::regclass, p.oid, f.opfnamespace, null from pg_amproc p join pg_opfamily f on f.oid = p.amprocfamily
  union all select 'pg_collation'::regclass, oid, collnamespace, null from pg_collation
  union all select 'pg_conversion'::regclass, oid, connamespace, null from pg_conversion
  union all select 'pg_ts_config'::regclass, oid, cfgnamespace, null from pg_ts_config
  union all select 'pg_ts_dict'::regclass, oid, dictnamespace, null from pg_ts_dict
  union all select 'pg_ts_parser'::regclass, oid, prsnamespace, null from pg_ts_parser
  union all select 'pg_ts_template'::regclass, oid, tmplnamespace, null from pg_ts_template
  union all select 'pg_extension'::regclass, oid, null, null from pg_extension
  union all select 'pg_event_trigger'::regclass, oid, null, null from pg_event_trigger
  union all select 'pg_cast'::regclass, oid, null, null from pg_cast
  union all select 'pg_transform'::regclass, oid, null, null from pg_transform
  union all select 'pg_language'::regclass, oid, null, null from pg_language
  union all select 'pg_am'::regclass, oid, null, null from pg_am
  union all select 'pg_foreign_data_wrapper'::regclass, oid, null, null from pg_foreign_data_wrapper
  union all select 'pg_foreign_server'::regclass, oid, null, null from pg_foreign_server`;

/** Postgres records no dependency for an operator's commutator and negator. */
const NEEDS = `
  select classid, objid, objsubid, refclassid, refobjid, refobjsubid from pg_depend
  union all
  select 'pg_operator'::regclass, o.oid, 0, 'pg_operator'::regclass, other, 0
    from pg_operator o cross join lateral unnest(array[o.oprcom::oid, o.oprnegate::oid]) other
    where other <> 0`;

const LEFT_OUT =
  "select oid, nspname from pg_namespace where nspname = any($1::text[])";

/**
 * A view is told by its name and not by the rule that makes it one. Statistics
 * go where their table goes, and an extension brings its own objects. `public`
 * is in every new database.
 */
const NEEDS_LEFT_OUT = `
  with placed (class, id, namespace, relation) as materialized (${PLACED}),
  left_out as (${LEFT_OUT}),
  needs as (${NEEDS}),
  of_extension as materialized (select classid, objid from pg_depend where deptype = 'e')
  select coalesce(
      case when exists (select 1 from pg_rewrite w where d.classid = 'pg_rewrite'::regclass and w.oid = d.objid and w.rulename = '_RETURN')
        then pg_describe_object('pg_class'::regclass, o.relation, 0)
        else pg_describe_object(d.classid, d.objid, d.objsubid) end, 'object') as object,
    coalesce(pg_describe_object(d.refclassid, d.refobjid, d.refobjsubid), 'object') as needed,
    l.nspname::text as schema
  from needs d
  join placed r on r.class = d.refclassid and r.id = d.refobjid
  join left_out l on l.oid = r.namespace
  join placed o on o.class = d.classid and o.id = d.objid
  left join pg_namespace n on n.oid = o.namespace
  where (n.oid is null or not (n.nspname = any($1::text[])
      or starts_with(n.nspname, 'pg_') or n.nspname = 'information_schema'))
    and not (d.refclassid = 'pg_namespace'::regclass and l.nspname = 'public')
    and not (d.classid = 'pg_statistic_ext'::regclass and exists (select 1 from pg_class c
      where c.oid = o.relation and c.relnamespace in (select oid from left_out)))
    and not exists (select 1 from of_extension e where e.classid = d.classid and e.objid = d.objid)
    and not exists (select 1 from of_extension e where e.classid = 'pg_class'::regclass and e.objid = o.relation)
    and not exists (select 1 from of_extension e where e.classid = d.refclassid and e.objid = d.refobjid)
  order by 1, 2 limit 1`;

/** Partitions, and tables that inherit: their rows are rows of the parent too. */
const ROWS_LEFT_OUT = `
  with left_out as (${LEFT_OUT})
  select p.oid::regclass::text as parent, c.oid::regclass::text as child, l.nspname::text as schema
  from pg_inherits i
  join pg_class c on c.oid = i.inhrelid join left_out l on l.oid = c.relnamespace
  join pg_class p on p.oid = i.inhparent
  where p.relkind in ('r', 'p', 'f') and p.relnamespace not in (select oid from left_out)
  order by 1, 2 limit 1`;

const neededSchema = z.object({
  object: z.string(),
  needed: z.string(),
  schema: z.string(),
});
const childSchema = z.object({
  parent: z.string(),
  child: z.string(),
  schema: z.string(),
});

const leftOut = (schema: string): string =>
  `\`${schema}\` is left out of copies by DATABASES_EXCLUDE_SCHEMAS`;

/** Postgres would refuse to restore a copy in which something kept points at something left out, and a table that is kept must keep its rows. */
export async function refuseMissingSchemas(
  session: OwnerSession,
  excludedSchemas: readonly string[],
  withRows: boolean,
): Promise<void> {
  if (excludedSchemas.length === 0) return;
  const [need] = await session.rows(NEEDS_LEFT_OUT, [excludedSchemas]);
  if (need !== undefined) {
    const { object, needed, schema } = neededSchema.parse(need);
    throw new AppError("excluded_schema_needed", {
      detail: `The ${object} needs the ${needed}, and ${leftOut(schema)}. Such a copy could not be restored. Remove the ${object}, or take the schema off that list.`,
    });
  }
  if (!withRows) return;
  const [rows] = await session.rows(ROWS_LEFT_OUT, [excludedSchemas]);
  if (rows === undefined) return;
  const { parent, child, schema } = childSchema.parse(rows);
  throw new AppError("excluded_schema_needed", {
    detail: `\`${child}\` holds rows of \`${parent}\`, and ${leftOut(schema)}. Those rows would be missing in the copy. Move the table to another schema, or take the schema off that list.`,
  });
}

const SCHEMA_NAMES = `
  select nspname::text as name from pg_namespace
   where not starts_with(nspname, 'pg_') and nspname <> 'information_schema'
   order by 1`;

export async function schemaNames(
  session: OwnerSession,
): Promise<readonly string[]> {
  const rows = await session.rows(SCHEMA_NAMES);
  return rows.map(({ name }) => String(name));
}
