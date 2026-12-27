import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { STACK_FILES } from "../src/setup/product.js";

const CLIENT = resolve(import.meta.dirname, "..");
const EXECUTABLE = 0o755;

/** An install runs the published image and has no source to build from. */
const forInstall = (text: string) =>
  text
    .replace(/^# Run `sh scripts\/setup\.sh` once first.*\n/m, "")
    .replace(/^ +build: .*\n/gm, "")
    .replaceAll("run sh scripts/setup.sh first", "it is missing in .env");

for (const file of STACK_FILES) {
  const to = resolve(CLIENT, "dist", "stack", file);
  await mkdir(dirname(to), { recursive: true });
  const text = await readFile(resolve(CLIENT, "..", file), "utf8");
  await writeFile(to, forInstall(text));
}
await chmod(resolve(CLIENT, "dist", "command.js"), EXECUTABLE);
