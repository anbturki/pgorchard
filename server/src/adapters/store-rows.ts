import { z } from "zod";
import { ERROR_CODES } from "../../../client/src/error-codes";
import type {
  Backup,
  Branch,
  Operation,
  Proposal,
  SchemaDifference,
  Warning,
} from "../../../client/src/types";
import {
  BACKUP_STATES,
  BRANCH_ORIGINS,
  BRANCH_STATES,
  OPERATION_KINDS,
  OPERATION_STATES,
  PROPOSAL_STATES,
} from "../constants";
import { OWN_SCHEMA } from "../product";

const time = z.date().transform((at) => at.toISOString());

const branchRow = z.object({
  id: z.string(),
  name: z.string(),
  origin: z.enum(BRANCH_ORIGINS),
  state: z.enum(BRANCH_STATES),
  database_name: z.string(),
  parent_id: z.string().nullable(),
  parent: z.string().nullable(),
  fork_version: z.number(),
  data: z.boolean(),
  created_at: time,
});

export interface StoredBranch extends Branch {
  readonly parentId: string | null;
}

export const BRANCH_SELECT = `
  select b.id, b.name, b.origin, b.state, b.database_name, b.parent_id, p.name as parent, b.fork_version, b.data, b.created_at
    from "${OWN_SCHEMA}"."branches" b left join "${OWN_SCHEMA}"."branches" p on p.id = b.parent_id`;

export function toBranch(row: unknown): StoredBranch {
  const { database_name, parent_id, ...rest } = branchRow.parse(row);
  return { ...rest, database: database_name, parentId: parent_id };
}

export const shownBranch = ({ parentId: _, ...branch }: StoredBranch): Branch =>
  branch;

const operationRow = z.object({
  id: z.string(),
  kind: z.enum(OPERATION_KINDS),
  state: z.enum(OPERATION_STATES),
  branch: z.string().nullable(),
  backup_id: z.string().nullable(),
  proposal_id: z.string().nullable(),
  error_code: z.enum(ERROR_CODES).nullable(),
  error_detail: z.string().nullable(),
  created_at: time,
  finished_at: time.nullable(),
});

export const OPERATION_SELECT = `
  select id, kind, state, branch, backup_id, proposal_id, error_code, error_detail, created_at, finished_at
    from "${OWN_SCHEMA}"."operations"`;

export function toOperation(row: unknown): Operation {
  const { error_code, error_detail, ...rest } = operationRow.parse(row);
  const error =
    error_code === null
      ? null
      : { code: error_code, detail: error_detail ?? "" };
  return { ...rest, error };
}

const proposalRow = z.object({
  id: z.string(),
  branch_id: z.string(),
  branch: z.string(),
  name: z.string(),
  state: z.enum(PROPOSAL_STATES),
  sql: z.string(),
  checksum: z.string(),
  base_version: z.number(),
  base_fingerprint: z.string(),
  source_branch_id: z.string().nullable(),
  source_branch: z.string().nullable(),
  source_version: z.number().nullable(),
  changes: z.custom<readonly SchemaDifference[]>(Array.isArray),
  warnings: z.custom<readonly Warning[]>(Array.isArray),
  check_error: z.string().nullable(),
  applied_version: z.number().nullable(),
  created_at: time,
});

export interface StoredProposal extends Proposal {
  readonly baseFingerprint: string;
  readonly sourceBranchId: string | null;
}

export const PROPOSAL_SELECT = `
  select p.id, p.branch_id, b.name as branch, p.name, p.state, p.sql, p.checksum, p.base_version, p.base_fingerprint,
         p.source_branch_id, p.source_branch, p.source_version, p.changes, p.warnings, p.check_error,
         p.applied_version, p.created_at
    from "${OWN_SCHEMA}"."proposals" p join "${OWN_SCHEMA}"."branches" b on b.id = p.branch_id`;

export function toProposal(row: unknown): StoredProposal {
  const {
    source_branch_id,
    base_fingerprint,
    branch_id: _,
    ...rest
  } = proposalRow.parse(row);
  return {
    ...rest,
    sourceBranchId: source_branch_id,
    baseFingerprint: base_fingerprint,
  };
}

export const shownProposal = ({
  sourceBranchId: _,
  baseFingerprint: __,
  ...proposal
}: StoredProposal): Proposal => proposal;

const backupRow = z.object({
  id: z.string(),
  branch: z.string(),
  state: z.enum(BACKUP_STATES),
  bytes: z.coerce.number().nullable(),
  sha256: z.string().nullable(),
  data: z.boolean(),
  created_at: time,
});

export const BACKUP_SELECT = `
  select id, branch, state, bytes, sha256, data, created_at from "${OWN_SCHEMA}"."backups"`;

export const toBackup = (row: unknown): Backup => backupRow.parse(row);
