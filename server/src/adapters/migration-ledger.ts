import { z } from "zod";
import type { Migration } from "../../../client/src/types";
import { OWN_SCHEMA } from "../product";
import { claimOwnSchema, refuseOutsiders } from "./own-schema";
import type { OwnerSession } from "./owner-sessions";

/*
 * The history of a database is kept inside it: a migration and its record are
 * then written in one transaction, and a copy of the database carries its
 * history along. Read and written on the pinned path only.
 */

const TABLE = `"${OWN_SCHEMA}"."migrations"`;

export interface LedgerEntry {
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
  readonly proposalId: string;
  readonly sourceBranchId: string | null;
  readonly sourceVersion: number | null;
}

const migrationSchema = z.object({
  version: z.number(),
  name: z.string(),
  sql: z.string(),
  checksum: z.string(),
  applied_at: z.date().transform((at) => at.toISOString()),
});

/** Makes the history table where it is missing. Safe to repeat. */
export async function setUpLedger(session: OwnerSession): Promise<void> {
  const sql = { query: session.rows };
  await claimOwnSchema(sql);
  await session.rows(
    `create table if not exists ${TABLE} (
       "version" int4 primary key,
       "name" text not null,
       "sql" text not null,
       "checksum" text not null,
       "proposal_id" uuid not null unique,
       "source_branch_id" uuid,
       "source_version" int4,
       "applied_at" timestamptz not null default now()
     )`,
  );
  await refuseOutsiders(sql);
}

async function numberOf(
  session: OwnerSession,
  text: string,
  values: readonly unknown[] = [],
): Promise<number> {
  const [row] = await session.rows(text, values);
  return z.object({ value: z.number() }).parse(row).value;
}

export const headOf = (session: OwnerSession): Promise<number> =>
  numberOf(
    session,
    `select coalesce(max("version"), 0)::int4 as value from ${TABLE}`,
  );

/** The branch's version its parent has merged already, or 0. */
export const mergedThrough = (session: OwnerSession, branchId: string) =>
  numberOf(
    session,
    `select coalesce(max("source_version"), 0)::int4 as value from ${TABLE}
      where "source_branch_id" = $1`,
    [branchId],
  );

/** The version a proposal was applied as, or `null`. */
export async function versionOfProposal(
  session: OwnerSession,
  proposalId: string,
): Promise<number | null> {
  const [row] = await session.rows(
    `select "version" as value from ${TABLE} where "proposal_id" = $1`,
    [proposalId],
  );
  return row === undefined
    ? null
    : z.object({ value: z.number() }).parse(row).value;
}

export async function migrationsAfter(
  session: OwnerSession,
  version: number,
): Promise<readonly Migration[]> {
  const rows = await session.rows(
    `select "version", "name", "sql", "checksum", "applied_at" from ${TABLE}
      where "version" > $1 order by "version"`,
    [version],
  );
  return z.array(migrationSchema).parse(rows);
}

/** Newest first, below `before` when it is given. */
export async function migrationPage(
  session: OwnerSession,
  before: number | null,
  limit: number,
): Promise<readonly Migration[]> {
  const rows = await session.rows(
    `select "version", "name", "sql", "checksum", "applied_at" from ${TABLE}
      where $1::int4 is null or "version" < $1 order by "version" desc limit $2`,
    [before, limit],
  );
  return z.array(migrationSchema).parse(rows);
}

/** Holds the history until the transaction ends, so two migrations never take one version. */
export async function lockLedger(session: OwnerSession): Promise<number> {
  await session.rows(`lock table ${TABLE} in exclusive mode`);
  return headOf(session);
}

export async function record(
  session: OwnerSession,
  version: number,
  entry: LedgerEntry,
): Promise<void> {
  await session.rows(
    `insert into ${TABLE} ("version", "name", "sql", "checksum", "proposal_id", "source_branch_id", "source_version")
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      version,
      entry.name,
      entry.sql,
      entry.checksum,
      entry.proposalId,
      entry.sourceBranchId,
      entry.sourceVersion,
    ],
  );
}
