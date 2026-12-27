import { randomBytes } from "node:crypto";
import { VERSION } from "./product.js";

export interface Plan {
  readonly project: string;
  readonly ports: { readonly server: number; readonly postgres: number };
}

const random = (bytes: number) => randomBytes(bytes).toString("hex");

export function envText({ project, ports }: Plan): string {
  return `# Whoever has the admin key can read, change and delete everything in the database.
ADMIN_KEY=${random(32)}
READ_KEY=${random(32)}

# The logins of the Postgres. They are set when it is first made: a change here does not change them.
POSTGRES_PASSWORD=${random(24)}
APP_DB_PASSWORD=${random(24)}
MANAGER_DB_PASSWORD=${random(24)}
LOADER_DB_PASSWORD=${random(24)}

# Tells this install apart from others. Its containers and data go by this name: do not change it.
COMPOSE_PROJECT_NAME=${project}

SERVER_IMAGE=ghcr.io/anbturki/pgorchard:${VERSION}
SERVER_PORT=${ports.server}
POSTGRES_PORT=${ports.postgres}
`;
}
