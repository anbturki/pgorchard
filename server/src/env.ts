import { z } from "zod";
import { LOG_LEVELS } from "./logger";
import { ENV_PREFIX } from "./product";

const KEY_MIN_LENGTH = 32;
const DEFAULT_PORT = 3920;
const MEBIBYTE = 1_048_576;

export const BACKUP_STORES = ["disk", "s3"] as const;

const listOf = (text: string): readonly string[] =>
  text
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");

const list = z.string().default("").transform(listOf);
const hosts = z
  .string()
  .default("")
  .transform((text) => listOf(text.toLowerCase()));

const hostsWithPort = hosts.refine(
  (items) =>
    items.every((item) => /^([a-z0-9._-]+|\[[0-9a-f:]+\]):\d{1,5}$/.test(item)),
  "list hosts with their port, such as old-database:5432",
);

const flag = z
  .enum(["true", "false"])
  .default("false")
  .transform((text) => text === "true");

function whole(fallback: number, minimum: number, maximum: number) {
  return z.coerce.number().int().min(minimum).max(maximum).default(fallback);
}

const postgresUrl = z
  .string()
  .regex(/^postgres(ql)?:\/\//, "a postgres:// URL");
const apiKey = z
  .string()
  .min(KEY_MIN_LENGTH)
  .regex(/^[\x21-\x7e]+$/, "visible ASCII characters only");

const schema = z
  .object({
    OWNER_URL: postgresUrl,
    MANAGER_URL: postgresUrl,
    LOADER_URL: postgresUrl,
    CA_FILE: z.string().optional(),
    PLAINTEXT_HOSTS: hosts,
    ALLOW_SUPERUSER: flag,
    ALLOW_DBLINK: flag,
    ADMIN_KEY: apiKey,
    READ_KEY: apiKey.optional(),
    EXCLUDE_SCHEMAS: list,
    TRUSTED_ROLES: list,
    IMPORT_PRIVATE_HOSTS: hostsWithPort,
    BACKUP_STORE: z.enum(BACKUP_STORES).default("disk"),
    BACKUP_DIR: z.string().default("/backups"),
    S3_BUCKET: z.string().optional(),
    S3_REGION: z.string().default("us-east-1"),
    S3_ENDPOINT: z.url().optional(),
    S3_PREFIX: z
      .string()
      .regex(/^([A-Za-z0-9._-]+\/)*$/, "end it with a slash")
      .default(""),
    S3_ACCESS_KEY_ID: z.string().optional(),
    S3_SECRET_ACCESS_KEY: z.string().optional(),
    PORT: whole(DEFAULT_PORT, 1, 65_535),
    LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
    MAX_REQUEST_BYTES: whole(10 * MEBIBYTE, 65_536, 50 * MEBIBYTE),
    MAX_SESSIONS: whole(10, 1, 200),
    MAX_OPERATIONS: whole(4, 1, 50),
    STATEMENT_TIMEOUT_MS: whole(30_000, 100, 240_000),
    LOCK_TIMEOUT_MS: whole(5_000, 100, 600_000),
    MIGRATION_TIMEOUT_MS: whole(600_000, 1_000, 86_400_000),
    COPY_TIMEOUT_MS: whole(21_600_000, 1_000, 604_800_000),
    SHUTDOWN_TIMEOUT_MS: whole(30_000, 0, 3_600_000),
  })
  .refine(
    (config) => config.BACKUP_STORE !== "s3" || Boolean(config.S3_BUCKET),
    { path: ["S3_BUCKET"], message: "needed when the backup store is s3" },
  )
  .refine((config) => config.READ_KEY !== config.ADMIN_KEY, {
    path: ["READ_KEY"],
    message: "must not be the admin key",
  });

type Variables = Readonly<Record<string, string | undefined>>;

/** The server's variables without their prefix; an empty one counts as not set, as compose files write them. */
function ownVariables(source: Variables): Variables {
  const own: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (name.startsWith(ENV_PREFIX) && value) {
      own[name.slice(ENV_PREFIX.length)] = value;
    }
  }
  return own;
}

/** Refuses to start on a bad value, naming the variable and never its value. */
export function loadConfig(source: Variables) {
  const result = schema.safeParse(ownVariables(source));
  if (result.success) return result.data;
  const problems = result.error.issues.map(
    ({ path, message }) => `${ENV_PREFIX}${path.join(".")}: ${message}`,
  );
  throw new Error(`invalid configuration\n${problems.join("\n")}`);
}

export type ServerConfig = ReturnType<typeof loadConfig>;
