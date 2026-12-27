import { relative } from "node:path";
import { requireDocker, startStack } from "./docker.js";
import { envText, type Plan } from "./env.js";
import { newProject, parseNewFolder, quoted, writeFolder } from "./folder.js";
import { startProblem } from "./lifecycle.js";
import { SETUP_USAGE } from "./options.js";
import { busyPort, freePorts, parsePort } from "./ports.js";
import { COMMAND, NAME } from "./product.js";
import {
  type Answers,
  answersFrom,
  type Given,
  readGiven,
} from "./settings.js";
import { openTerminal, print, type Terminal } from "./terminal.js";
import { UsageError } from "./usage-error.js";

const DEFAULT_PORT = 3920;
const PORTS = 2;
const DOCS = "https://github.com/anbturki/pgorchard#quickstart";

async function askPorts(answers: Answers) {
  const parse = async (text: string) => {
    const server = parsePort(text);
    const given = answers.given("postgres-port");
    const postgres = given === undefined ? server + 1 : parsePort(given);
    if (server === postgres)
      throw new UsageError("The two ports have to differ.");
    const busy = await busyPort([server, postgres]);
    if (busy === null) return { server, postgres };
    const free = await freePorts(DEFAULT_PORT, PORTS);
    throw new UsageError(
      `Port ${busy} is in use on this machine. ${free} and ${free + 1} are free.`,
    );
  };
  const suggested =
    answers.terminal === null
      ? DEFAULT_PORT
      : await freePorts(DEFAULT_PORT, PORTS);
  return answers.read({
    name: "port",
    text: "Port for the server. Its Postgres takes the next one",
    parse,
    fallback: String(suggested),
  });
}

async function collect(given: Given, terminal: Terminal | null) {
  const { engine, compose } = await requireDocker();
  print(`Found Docker ${engine} with Compose ${compose}.\n`);
  const folder =
    given.folder === undefined && terminal !== null
      ? await terminal.ask("Folder to make", parseNewFolder, NAME)
      : await parseNewFolder(given.folder ?? NAME);
  const ports = await askPorts(answersFrom(given, terminal));
  return { folder, ports };
}

function printEnd(folder: string, ports: Plan["ports"]) {
  const at = quoted(relative(process.cwd(), folder) || ".");
  const file = at.startsWith("/") ? at : `./${at}`;
  print(`\npgorchard runs, from ${folder}.\n`);
  print(`  Server    http://127.0.0.1:${ports.server}`);
  print(
    `  Postgres  127.0.0.1:${ports.postgres}, database app, login app_owner\n`,
  );
  print("The keys and passwords are in the .env of that folder. Load them:\n");
  print(`  . ${file}/.env\n`);
  print("Then list the branches of the database:\n");
  print(
    `  curl -s http://127.0.0.1:$SERVER_PORT/v1/branches -H "authorization: Bearer $ADMIN_KEY"\n`,
  );
  print(`Make a branch and try a migration on it: ${DOCS}\n`);
  print(`Stop it, keeping everything:  ${COMMAND} stop ${at}`);
  print(`Remove it with all its data:  ${COMMAND} uninstall ${at}`);
}

export async function setup(args: string[]): Promise<void> {
  const given = await readGiven(args);
  if (given.switches.has("help")) return print(SETUP_USAGE);
  const asks = !given.switches.has("yes");
  if (asks && !process.stdin.isTTY) {
    throw new UsageError(
      `There is no terminal to ask in. Add --yes to take the defaults for what you leave out.\n\n${SETUP_USAGE}`,
    );
  }
  const terminal = asks ? openTerminal() : null;
  const plan = await collect(given, terminal).finally(() => terminal?.close());
  const { folder } = plan;
  const project = newProject(folder);
  await writeFolder(folder, project, envText({ ...plan, project }));
  print(`\nWrote ${folder}. Starting, which downloads about 160 MB once.`);
  if (await startStack(folder)) return printEnd(folder, plan.ports);
  throw startProblem(folder);
}
