import type { Backup, Operation, Page } from "../../../client/src/types";
import { MAIN_BRANCH } from "../constants";
import { OWN_SCHEMA } from "../product";
import type { ManagerDatabase, Query } from "./manager-database";
import {
  BACKUP_SELECT,
  BRANCH_SELECT,
  OPERATION_SELECT,
  PROPOSAL_SELECT,
  type StoredBranch,
  type StoredProposal,
  toBackup,
  toBranch,
  toOperation,
  toProposal,
} from "./store-rows";

/** The server's own tables. `after` is the id the last page ended with. */

export interface PageRequest {
  readonly limit: number;
  readonly after: string | null;
}

export type NewBranch = Pick<
  StoredBranch,
  "id" | "name" | "origin" | "database" | "parentId" | "data"
>;

export type NewProposal = Omit<
  StoredProposal,
  "branch" | "state" | "applied_version" | "created_at"
> & { readonly branchId: string };

async function pageOf<T extends { readonly id: string }>(
  sql: Query,
  request: PageRequest,
  { select, id, toItem }: PageShape<T>,
  filter: { readonly column: string; readonly value: string } | null = null,
): Promise<Page<T>> {
  const wheres = [`($1::uuid is null or ${id} < $1)`];
  if (filter !== null) wheres.push(`${filter.column} = $3`);
  const values = [request.after, request.limit + 1];
  const rows = await sql.query(
    `${select} where ${wheres.join(" and ")} order by ${id} desc limit $2`,
    filter === null ? values : [...values, filter.value],
  );
  const data = rows.slice(0, request.limit).map(toItem);
  const hasMore = rows.length > request.limit;
  return { data, next_cursor: hasMore ? (data.at(-1)?.id ?? null) : null };
}

interface PageShape<T> {
  readonly select: string;
  readonly id: string;
  readonly toItem: (row: unknown) => T;
}

const branchShape: PageShape<StoredBranch> = {
  select: BRANCH_SELECT,
  id: "b.id",
  toItem: toBranch,
};
const proposalShape: PageShape<StoredProposal> = {
  select: PROPOSAL_SELECT,
  id: "p.id",
  toItem: toProposal,
};
const backupShape: PageShape<Backup> = {
  select: BACKUP_SELECT,
  id: "id",
  toItem: toBackup,
};
const operationShape: PageShape<Operation> = {
  select: OPERATION_SELECT,
  id: "id",
  toItem: toOperation,
};

async function first<T>(
  sql: Query,
  { select, toItem }: PageShape<T>,
  where: string,
  value: string,
): Promise<T | null> {
  const [row] = await sql.query(`${select} where ${where} = $1`, [value]);
  return row === undefined ? null : toItem(row);
}

const branchQueries = (sql: Query) => ({
  branch: (name: string) => first(sql, branchShape, "b.name", name),
  branchById: (id: string) => first(sql, branchShape, "b.id", id),
  branches: (page: PageRequest) => pageOf(sql, page, branchShape),

  /** The branch for the database the server was started with. */
  async ensureMain(id: string, database: string): Promise<StoredBranch> {
    await sql.query(
      `insert into "${OWN_SCHEMA}"."branches" (id, name, origin, state, database_name)
       values ($1, $2, 'main', 'ready', $3) on conflict (name) do nothing`,
      [id, MAIN_BRANCH, database],
    );
    const main = await first(sql, branchShape, "b.name", MAIN_BRANCH);
    if (main === null) throw new Error("the main branch is missing");
    return main;
  },

  async setForkVersion(id: string, version: number): Promise<void> {
    await sql.query(
      `update "${OWN_SCHEMA}"."branches" set fork_version = $2 where id = $1`,
      [id, version],
    );
  },

  async deleteBranch(id: string): Promise<void> {
    await sql.query(`delete from "${OWN_SCHEMA}"."branches" where id = $1`, [
      id,
    ]);
  },

  async hasChildren(id: string): Promise<boolean> {
    const rows = await sql.query(
      `select 1 from "${OWN_SCHEMA}"."branches" where parent_id = $1 limit 1`,
      [id],
    );
    return rows.length > 0;
  },
});

const proposalQueries = (sql: Query) => ({
  proposal: (id: string) => first(sql, proposalShape, "p.id", id),
  proposals: (page: PageRequest, branchId: string | null) =>
    pageOf(
      sql,
      page,
      proposalShape,
      branchId === null ? null : { column: "p.branch_id", value: branchId },
    ),

  async addProposal(proposal: NewProposal): Promise<void> {
    await sql.query(
      `insert into "${OWN_SCHEMA}"."proposals"
         (id, branch_id, name, state, sql, checksum, base_version, source_branch_id,
          source_branch, source_version, changes, warnings, check_error, base_fingerprint)
       values ($1, $2, $3, 'open', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        proposal.id,
        proposal.branchId,
        proposal.name,
        proposal.sql,
        proposal.checksum,
        proposal.base_version,
        proposal.sourceBranchId,
        proposal.source_branch,
        proposal.source_version,
        JSON.stringify(proposal.changes),
        JSON.stringify(proposal.warnings),
        proposal.check_error,
        proposal.baseFingerprint,
      ],
    );
  },

  async markApplied(id: string, version: number): Promise<void> {
    await sql.query(
      `update "${OWN_SCHEMA}"."proposals" set state = 'applied', applied_version = $2 where id = $1`,
      [id, version],
    );
  },

  /** Whether it was still open. */
  async discard(id: string): Promise<boolean> {
    const rows = await sql.query(
      `update "${OWN_SCHEMA}"."proposals" set state = 'discarded'
        where id = $1 and state = 'open' returning id`,
      [id],
    );
    return rows.length > 0;
  },
});

const backupQueries = (sql: Query) => ({
  backup: (id: string) => first(sql, backupShape, "id", id),
  backups: (page: PageRequest) => pageOf(sql, page, backupShape),

  async describeBackup(
    id: string,
    { bytes, sha256 }: { readonly bytes: number; readonly sha256: string },
  ): Promise<void> {
    await sql.query(
      `update "${OWN_SCHEMA}"."backups" set bytes = $2, sha256 = $3 where id = $1`,
      [id, bytes, sha256],
    );
  },

  async deleteBackup(id: string): Promise<void> {
    await sql.query(`delete from "${OWN_SCHEMA}"."backups" where id = $1`, [
      id,
    ]);
  },
});

const operationReads = (sql: Query) => ({
  operation: (id: string) => first(sql, operationShape, "id", id),
  operations: (page: PageRequest) => pageOf(sql, page, operationShape),
});

const READY_FOR_MS = 1_000;

/** Asks at most once in the time, however many want to know. */
function remembered<T>(forMs: number, ask: () => Promise<T>): () => Promise<T> {
  let asked: { readonly at: number; readonly answer: Promise<T> } | null = null;
  return () => {
    const now = performance.now();
    if (asked === null || now - asked.at > forMs) {
      asked = { at: now, answer: ask() };
    }
    return asked.answer;
  };
}

export function createStore(database: ManagerDatabase) {
  return {
    ...branchQueries(database),
    ...proposalQueries(database),
    ...backupQueries(database),
    ...operationReads(database),
    isReady: remembered(READY_FOR_MS, () =>
      database.query("select 1").then(
        () => true,
        () => false,
      ),
    ),
  };
}

export type Store = ReturnType<typeof createStore>;

/**
 * The rows change places, in the transaction that renames the databases.
 * `main` keeps its row and gets the branch's database; the branch's row now
 * stands for the old one. Branches made from either count as made from `main`.
 */
export async function swapRows(
  sql: Query,
  swap: {
    readonly mainId: string;
    readonly branchId: string;
    readonly asideName: string;
    readonly asideDatabase: string;
  },
): Promise<void> {
  const { mainId, branchId, asideName, asideDatabase } = swap;
  await sql.query(
    `update "${OWN_SCHEMA}"."branches" b set data = other.data
       from "${OWN_SCHEMA}"."branches" other
      where (b.id = $1 and other.id = $2) or (b.id = $2 and other.id = $1)`,
    [mainId, branchId],
  );
  await sql.query(
    `update "${OWN_SCHEMA}"."branches" set parent_id = $1 where parent_id = $2`,
    [mainId, branchId],
  );
  await sql.query(
    `update "${OWN_SCHEMA}"."branches"
        set name = $2, origin = 'replaced', database_name = $3, parent_id = null, fork_version = 0
      where id = $1`,
    [branchId, asideName, asideDatabase],
  );
  await sql.query(
    `update "${OWN_SCHEMA}"."proposals" set state = 'discarded'
      where branch_id = any($1::uuid[]) and state = 'open'`,
    [[mainId, branchId]],
  );
}
