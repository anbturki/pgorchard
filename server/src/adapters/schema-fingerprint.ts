import { z } from "zod";
import { OWN_SCHEMA } from "../product";
import type { OwnerSession } from "./owner-sessions";

/*
 * Every row the catalogue holds about what is in a database, but for columns
 * that vacuum, a rewrite or a refresh change. It says whether anything at all
 * was altered, and means nothing in another database.
 */

/** What initdb made has a lower number. */
const FIRST_USER_OID = 16384;

const CATALOGUES: Record<
  string,
  { readonly namespace?: string; readonly volatile?: readonly string[] }
> = {
  pg_class: {
    namespace: "relnamespace",
    volatile: [
      "relfilenode",
      "relpages",
      "reltuples",
      "relallvisible",
      "relallfrozen",
      "reltoastrelid",
      "relhasindex",
      "relhasrules",
      "relhastriggers",
      "relhassubclass",
      "relispopulated",
      "relfrozenxid",
      "relminmxid",
    ],
  },
  pg_proc: { namespace: "pronamespace" },
  pg_type: { namespace: "typnamespace" },
  pg_constraint: { namespace: "connamespace" },
  pg_operator: { namespace: "oprnamespace" },
  pg_opclass: { namespace: "opcnamespace" },
  pg_opfamily: { namespace: "opfnamespace" },
  pg_collation: { namespace: "collnamespace" },
  pg_conversion: { namespace: "connamespace" },
  pg_statistic_ext: { namespace: "stxnamespace" },
  pg_ts_config: { namespace: "cfgnamespace" },
  pg_ts_dict: { namespace: "dictnamespace" },
  pg_amop: {},
  pg_amproc: {},
  pg_cast: {},
  pg_default_acl: {},
  pg_event_trigger: {},
  pg_extension: {},
  pg_foreign_data_wrapper: {},
  pg_foreign_server: {},
  pg_language: {},
  pg_publication: {},
  pg_publication_namespace: {},
  pg_publication_rel: {},
};

const rowsOf = ([catalogue, { namespace, volatile = [] }]: [
  string,
  (typeof CATALOGUES)[string],
]) => `
  select '${catalogue}' as catalogue, to_jsonb(o) - array[${volatile.map((name) => `'${name}'`).join(", ")}]::text[] as entry
    from ${catalogue} o where o.oid >= ${FIRST_USER_OID}
    ${namespace === undefined ? "" : `and o.${namespace} in (select oid from n)`}`;

/** The parts of a relation, which have no number of their own or follow it. */
const PARTS = `
  select 'pg_attribute', jsonb_build_array(a.attrelid, a.attnum, a.attname, a.atttypid, a.atttypmod, a.attnotnull, a.attidentity,
      a.attgenerated, a.attisdropped, a.attislocal, a.attinhcount, a.attcollation, a.attstorage, a.attcompression, a.attoptions, a.attfdwoptions, a.attacl)
    from pg_attribute a join c on c.oid = a.attrelid where a.attnum > 0
  union all
  select 'pg_attrdef', jsonb_build_array(d.adrelid, d.adnum, d.adbin) from pg_attrdef d join c on c.oid = d.adrelid
  union all
  select 'pg_index', to_jsonb(i) - 'indcheckxmin' from pg_index i join c on c.oid = i.indrelid
  union all
  select 'pg_trigger', to_jsonb(t) from pg_trigger t join c on c.oid = t.tgrelid
  union all
  select 'pg_policy', to_jsonb(p) from pg_policy p join c on c.oid = p.polrelid
  union all
  select 'pg_enum', to_jsonb(e) from pg_enum e join pg_type t on t.oid = e.enumtypid
    where t.typnamespace in (select oid from n)
  union all
  select 'pg_ts_config_map', to_jsonb(m) from pg_ts_config_map m where m.mapcfg >= ${FIRST_USER_OID}
  union all
  select 'pg_rewrite', to_jsonb(w) from pg_rewrite w join c on c.oid = w.ev_class
  union all
  select 'pg_sequence', to_jsonb(s) from pg_sequence s join c on c.oid = s.seqrelid
  union all
  select 'pg_inherits', to_jsonb(h) from pg_inherits h join c on c.oid = h.inhrelid
  union all
  select 'pg_partitioned_table', to_jsonb(p) from pg_partitioned_table p join c on c.oid = p.partrelid
  union all
  select 'pg_foreign_table', to_jsonb(f) from pg_foreign_table f join c on c.oid = f.ftrelid
  union all
  select 'pg_aggregate', to_jsonb(g) from pg_aggregate g join pg_proc p on p.oid = g.aggfnoid
    where p.oid >= ${FIRST_USER_OID}
  union all
  select 'pg_range', to_jsonb(r) from pg_range r where r.rngtypid >= ${FIRST_USER_OID}
  union all
  select 'pg_namespace', to_jsonb(n) from n`;

const FINGERPRINT = `
  with n as (select * from pg_namespace
      where nspname !~ '^pg_(toast|temp_)' and nspname <> '${OWN_SCHEMA}'),
  c as (select oid from pg_class where oid >= ${FIRST_USER_OID} and relnamespace in (select oid from n)),
  entries as (${Object.entries(CATALOGUES).map(rowsOf).join("\n  union all\n")}
  union all
  ${PARTS}),
  hashes as (select encode(sha256(convert_to(catalogue || ' ' || entry::text, getdatabaseencoding())), 'hex') as hash from entries)
  select encode(sha256(convert_to(coalesce(string_agg(hash, '' order by hash collate "C"), ''), 'UTF8')), 'hex') as fingerprint from hashes`;

export async function schemaFingerprint(
  session: OwnerSession,
): Promise<string> {
  const [row] = await session.rows(FINGERPRINT);
  return z.object({ fingerprint: z.string() }).parse(row).fingerprint;
}
