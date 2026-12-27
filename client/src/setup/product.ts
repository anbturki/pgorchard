import { readFileSync } from "node:fs";

interface Manifest {
  readonly version: string;
}

const manifest: Manifest = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
);

export const VERSION = manifest.version;
export const NAME = "pgorchard";
const TAG = VERSION.includes("-") ? "@next" : "";
export const COMMAND = `npx ${NAME}${TAG}`;
/** Compose makes every container here itself. */
export const INSTALL_LABELS: readonly string[] = [];
/** What an uninstall deletes. */
export const DATA = "the Postgres, its branches and the backups";
/** What a stop leaves, and what of value it deletes. */
export const KEPT_ON_STOP = "its data and the folder";
export const LOST_ON_STOP: string | null = null;
/** Kept as they are in the repository, below `dist/stack/` in the package. */
export const STACK_FILES = [
  "compose.yaml",
  "examples/quickstart/init.sql",
] as const;
