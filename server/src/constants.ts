export * from "../../client/src/closed-sets";

export const MAIN_BRANCH = "main";
export const PAGE_LIMIT = { default: 20, maximum: 100 } as const;

export const LOOPBACK_HOSTS: readonly string[] = [
  "localhost",
  "127.0.0.1",
  "[::1]",
];

export const SQL_LIMITS = {
  defaultRows: 1_000,
  maximumRows: 10_000,
  answerBytes: 10 * 1_024 * 1_024,
  /** From Postgres, for one call. */
  receivedBytes: 32 * 1_024 * 1_024,
  scriptLength: 1_000_000,
  params: 1_000,
} as const;

export const ROW_LIMITS = { perWrite: 1_000 } as const;

export const NAME_LIMIT = 63;
export const MIGRATION_NAME_LIMIT = 200;
