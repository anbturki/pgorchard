import { z } from "zod";
import {
  EXPORT_FORMATS,
  IMPORT_TLS_MODES,
  MIGRATION_NAME_LIMIT,
  NAME_LIMIT,
  ROW_LIMITS,
  SQL_LIMITS,
} from "../constants";

const MAX_IMPORT_SCHEMAS = 100;
const MAX_URL_LENGTH = 4_096;

/** Names appear in paths, so they hold nothing a path would need escaped. */
export const branchName = z
  .string()
  .max(NAME_LIMIT)
  .regex(
    /^[a-z0-9][a-z0-9._-]*$/,
    "use lower-case letters, digits, dots, hyphens and underscores",
  );

/** Postgres text holds no NUL. */
const text = (maximum: number) =>
  z
    .string()
    .min(1)
    .max(maximum)
    .refine((value) => !value.includes("\0"), "it holds a NUL character");

const sql = text(SQL_LIMITS.scriptLength);
const migrationName = text(MIGRATION_NAME_LIMIT);
export const postgresName = text(NAME_LIMIT);

export const idSchema = z.uuid();

export const branchInput = z.strictObject({
  name: branchName,
  parent: branchName.optional(),
  data: z.boolean().optional(),
});

export const promotion = z.strictObject({
  confirm: z.string().optional(),
  accept_lost_writes: z.boolean().optional(),
  accept_lost_schemas: z.array(postgresName).optional(),
});

export const migrationInput = z.strictObject({ name: migrationName, sql });
export const mergeInput = z.strictObject({ name: migrationName.optional() });
export const applyInput = z.strictObject({
  checksum: z.string(),
  confirm: z.boolean().optional(),
});

export const sqlInput = z.strictObject({
  sql,
  params: z.array(z.json()).max(SQL_LIMITS.params).optional(),
  write: z.boolean().optional(),
  confirm: z.boolean().optional(),
  max_rows: z.int().min(1).max(SQL_LIMITS.maximumRows).optional(),
});

const UNSAFE_COLUMN = "__proto__";
/** Such a key would be left out without a word. */
const row = z.preprocess(
  (value, context) => {
    if (typeof value === "object" && value !== null) {
      if (Object.hasOwn(value, UNSAFE_COLUMN)) {
        context.addIssue(`\`${UNSAFE_COLUMN}\` cannot be written here`);
      }
    }
    return value;
  },
  z.record(z.string(), z.json()),
);
const filledRow = row.refine(
  (value) => Object.keys(value).length > 0,
  "name at least one column",
);

export const rowsInput = z.strictObject({
  rows: z.array(row).min(1).max(ROW_LIMITS.perWrite),
});
export const rowChange = z.strictObject({ key: filledRow, values: filledRow });
export const rowsRemoval = z.strictObject({
  keys: z.array(filledRow).min(1).max(ROW_LIMITS.perWrite),
  confirm: z.boolean().optional(),
});

export const backupInput = z.strictObject({ branch: branchName });
export const restoreInput = z.strictObject({
  name: branchName,
  permissions: z.boolean().optional(),
});
export const importInput = z.strictObject({
  name: branchName,
  source_url: text(MAX_URL_LENGTH),
  tls: z.enum(IMPORT_TLS_MODES).optional(),
  schemas: z.array(postgresName).min(1).max(MAX_IMPORT_SCHEMAS).optional(),
});

export const exportFormat = z.enum(EXPORT_FORMATS);

export const rowPosition = z.union([
  z.strictObject({ after: z.array(z.string()).min(1) }),
  z.strictObject({ offset: z.int().min(0) }),
]);
