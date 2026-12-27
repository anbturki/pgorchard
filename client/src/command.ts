#!/usr/bin/env node
import { LIFECYCLE_USAGE, start, stop, uninstall } from "./setup/lifecycle.js";
import { COMMAND } from "./setup/product.js";
import { setup } from "./setup/setup.js";
import { UsageError } from "./setup/usage-error.js";

const EXIT = { failed: 1, usage: 2 } as const;
const USAGE = `Usage:
  ${COMMAND} setup [FOLDER]             Installs pgorchard with Docker. --help lists the settings.
${LIFECYCLE_USAGE.replace("Usage:\n", "")}`;

const COMMANDS: ReadonlyMap<string, (args: string[]) => Promise<void>> =
  new Map([
    ["setup", setup],
    ["start", start],
    ["stop", stop],
    ["uninstall", uninstall],
  ]);

async function main([command = "", ...args]: string[]): Promise<void> {
  if (command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return;
  }
  const perform = COMMANDS.get(command);
  if (perform === undefined) throw new UsageError(USAGE);
  await perform(args);
}

function isUsageProblem(error: unknown): boolean {
  if (error instanceof UsageError) return true;
  const code = error instanceof Error && "code" in error ? error.code : "";
  return String(code).startsWith("ERR_PARSE_ARGS");
}

await main(process.argv.slice(2)).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = isUsageProblem(error) ? EXIT.usage : EXIT.failed;
});
