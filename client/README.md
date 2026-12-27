# pgorchard

The setup command and the TypeScript client for [pgorchard](https://github.com/anbturki/pgorchard), a server you run next to your own Postgres for branches, reviewed migrations, backups, and SQL over HTTP. It runs on Node 22.12 or later and on Bun.

Install the server with Docker, with a Postgres to try it on. It asks for what it needs, and ends with the address and where the keys are:

```sh
npx pgorchard@next setup
```

`npx pgorchard@next start`, `npx pgorchard@next stop` and `npx pgorchard@next uninstall` take the folder it made. For a Postgres you have, see [the README](https://github.com/anbturki/pgorchard#use-it-with-your-own-postgres). Then, in your program's folder:

```sh
npm install pgorchard@next
```

```ts
import { createDatabaseClient, DatabaseError } from "pgorchard";

const databases = createDatabaseClient({
  url: "http://127.0.0.1:3920",
  key: process.env.ADMIN_KEY ?? "",
});

const { operations, proposals } = databases;
await operations.wait(await databases.branches.create({ name: "add-phones" }));

const proposal = await databases.branch("add-phones").propose({
  name: "add phones",
  sql: "alter table customers add column phone text",
});
console.log(proposal.changes, proposal.warnings);

try {
  const { id, checksum } = proposal;
  await operations.wait(await proposals.apply(id, { checksum }));
} catch (error) {
  if (error instanceof DatabaseError) console.error(error.code, error.message);
}
```

| Call | What it does |
|---|---|
| `branches.create`, `branches.list` | Copies a branch, lists them |
| `branch(name)` | `get`, `delete`, `promote`, `diff`, `migrations`, `propose`, `merge`, `sql`, `tables`, `table`, `rows`, `insert`, `update`, `deleteRows`, `export` |
| `proposals` | `get`, `list`, `apply`, `discard` |
| `backups` | `create`, `get`, `list`, `restore`, `delete`, `file` |
| `import(input)` | Copies another server's database into a new branch |
| `operations` | `get`, `list`, and `wait(operation)`, which rejects when it failed |

**Update a server at 0.1.0-alpha.1 that sets `DATABASES_EXCLUDE_SCHEMAS`.** Its `promote` could put a database live without the schemas you left out, and a backup could say `succeeded` and not be restorable. [What changed](https://github.com/anbturki/pgorchard#coming-from-010-alpha1).

The [HTTP API](https://github.com/anbturki/pgorchard/blob/main/docs/http-api.md) describes each call. Keep the key on your servers.
