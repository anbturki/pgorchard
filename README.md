# pgorchard

pgorchard is a server you run next to your own Postgres. It gives you database branches, migrations that are tried and reviewed before they run, backups you can restore beside the original, and an HTTP API for SQL and tables.

Part of Duraton, a family of open source backend modules. It works on its own.

**Status: alpha.** Anything may change between versions. If you run 0.1.0-alpha.1, with `DATABASES_EXCLUDE_SCHEMAS` set, read [what changed](#coming-from-010-alpha1): it could lose those schemas, or make a backup that cannot be restored.

The project is provided as is. There is no promised support, response time or roadmap.

## What you get

- **Branches.** A full copy of your database, or only its schema, on the same Postgres server and with the same logins. Your app connects to it as to any database.
- **Migrations with review.** Each one is run on an empty copy of the schema first. You see what it really changes and what it would remove, and then apply exactly that text.
- **Merge.** What you applied on a branch becomes one migration to review on its parent.
- **Backups** on a disk or an S3 bucket, read back and checked by SHA-256. A restore makes a new branch and touches nothing else. Once you have looked at it, `promote` puts it in the place of `main`.
- **Import and export.** Copy a database from another server into a branch, or download one with `pg_dump`.
- **SQL and tables over HTTP.** Statements are read-only unless you say otherwise.
- **Confirmation.** A call that removes something is refused until it says so: `confirm`.
- A [TypeScript client](client/README.md).

## Quickstart

You need Docker Engine 28 or later with Compose, Node.js 22.12 or later for the command, and `curl` to make the calls. It starts a Postgres with a small app database in it, called `app`. For a Postgres you have, see [below](#use-it-with-your-own-postgres).

1. Install both. It asks for a folder and a port, and Enter takes the default of each. Then it downloads the images, starts them, waits until both are healthy, and shows the address and where the keys are.

   ```sh
   npx pgorchard@next setup
   ```

   It writes nothing until the last answer, and never into a folder that has files. The keys it makes are in `.env` in that folder, which only you can read and git ignores. With `--yes` it asks nothing and takes the defaults. `npx pgorchard@next setup --help` lists the flags.

2. Make a branch. Long work answers at once with an operation; ask for it until its `state` is `succeeded`.

   ```sh
   . ./pgorchard/.env
   api() { curl -s "http://127.0.0.1:$SERVER_PORT/v1/$2" -X "$1" -H "authorization: Bearer $ADMIN_KEY" ${3:+-d "$3"}; echo; }

   api POST branches '{"name":"add-phones"}'
   api GET operations
   ```

3. Propose a migration on the branch. The answer shows what it changed on the trial copy, and its `id` and `checksum`.

   ```sh
   proposal=$(api POST branches/add-phones/migrations '{"name":"add phones","sql":"alter table customers add column phone text"}')
   echo "$proposal"
   value() { echo "$proposal" | sed "s/.*\"$1\":\"\([^\"]*\)\".*/\1/"; }
   api POST "proposals/$(value id)/apply" "{\"checksum\":\"$(value checksum)\"}"
   ```

4. Compare the branch with `main`, and merge it.

   ```sh
   api GET branches/add-phones/diff
   proposal=$(api POST branches/add-phones/merge '{}')
   api POST "proposals/$(value id)/apply" "{\"checksum\":\"$(value checksum)\"}"
   ```

5. Read `main`, and see a dangerous statement refused.

   ```sh
   api GET branches/main/tables/public/customers/rows
   api POST branches/main/sql '{"sql":"delete from customers","write":true}'
   ```

`npx pgorchard@next stop pgorchard` stops both and keeps the data; `npx pgorchard@next start pgorchard` starts them again, and takes a change in `.env`. `npx pgorchard@next uninstall pgorchard` removes everything it made, with the database and its backups. It asks first; `--yes` does not.

## Use it with your own Postgres

The server is the image `ghcr.io/anbturki/pgorchard:next`, for amd64 and arm64. It needs PostgreSQL 17 or 18, and three logins that are not superusers:

- the **owner** of your app's database, which you probably have;
- the **manager**, a new login that makes, renames and drops databases. It has a small database of its own and never connects to yours;
- the **loader**, a new login that owns nothing. It fills the database of an import or a restore, so code hidden in one does not run as the owner. The owner then takes the result over.

As an administrator, with your owner's name in place of `app_owner`:

```sql
create role pgorchard login createdb password '<a long random password>';
grant app_owner to pgorchard;
grant pg_signal_backend to pgorchard;
create database pgorchard owner pgorchard;
revoke all on database pgorchard from public;

create role pgorchard_loader login password '<another long random password>';
grant pgorchard_loader to app_owner;
```

Never grant the manager to the owner: SQL sent to pgorchard runs as the owner, and could then make and drop databases. The server refuses to start with such a login.

On PostgreSQL run by a provider, the owner of the database must be able to be granted to another role. Then start it:

```sh
ADMIN_KEY="$(openssl rand -hex 32)"; echo "$ADMIN_KEY"
docker run -d --name pgorchard --memory 1g -p 127.0.0.1:3920:3920 -v pgorchard-backups:/backups \
  -e DATABASES_OWNER_URL='postgres://app_owner:<password>@db.example.com:5432/app' \
  -e DATABASES_MANAGER_URL='postgres://pgorchard:<password>@db.example.com:5432/pgorchard' \
  -e DATABASES_LOADER_URL='postgres://pgorchard_loader:<password>@db.example.com:5432/app' \
  -e DATABASES_ADMIN_KEY="$ADMIN_KEY" \
  ghcr.io/anbturki/pgorchard:next
```

It adds one schema to your database, `pgorchard`, which holds the history of its migrations. The connection is encrypted and the certificate checked. [Configuration](docs/configuration.md) lists every variable, and the [HTTP API](docs/http-api.md) every call and error.

**From an app or a script:**

```ts
import { createDatabaseClient } from "pgorchard";

const databases = createDatabaseClient({ url: "http://127.0.0.1:3920", key });
const operation = await databases.branches.create({ name: "add-phones" });
await databases.operations.wait(operation);
```

**A backup every night** is a line in your scheduler. pgorchard has no schedule of its own and never deletes an old backup by itself:

```sh
0 3 * * * curl -sf http://127.0.0.1:3920/v1/backups -H "authorization: Bearer $ADMIN_KEY" -d '{"branch":"main"}'
```

The call answers before the backup is made. Look at `GET /v1/backups` from your monitoring, and warn when the newest `ready` one is too old. A backup fails, for example, when another login has made something in the database.

## Before you rely on it

- **Keep it private.** The admin key can read, change and delete everything in the database. Do not put the server on the internet; if others must reach it, put a proxy with TLS in front.
- **The read key reads everything**, in every branch and every row, whatever your row level security says. It also reads the text of every migration, so never write a password in one. It can call any function the owner may call. Postgres stops it from changing rows, but not from keeping the server busy, ending the owner's other sessions or sending a `notify`.
- **Backups are not encrypted by pgorchard.** Use an encrypted disk or bucket. Keep a copy away from the database server: with the default setting, a lost machine can take both.
- **Try a restore** before you need one.
- **Let only the owner create objects** in the database. In a copy everything belongs to the owner, so code another login wrote would run as the owner. pgorchard refuses such a copy, unless you [trust that login](docs/configuration.md#branches-and-copies). Writing to a table through pgorchard runs its triggers as the owner too.
- **Import only databases you trust.** While it is loaded, code in a dump runs as the loader, which owns nothing else. Afterwards its functions, defaults and triggers are part of the branch, and run as whoever uses it: as the owner, when you write to it through pgorchard or copy it. The code can also change the loader's own password or settings. The next import or restore then fails, and you give the login a new password and take its settings away. An import can reach only public addresses, unless you [allow a private one](docs/configuration.md#imports).

## Coming from 0.1.0-alpha.1

**If you set `DATABASES_EXCLUDE_SCHEMAS`, update the server.** Without that setting, neither problem below concerns you.

- **`promote` put a database live without the schemas you left out.** It now refuses, and names them, until you list them in `accept_lost_schemas`. What an earlier `promote` left behind is still in the branch `main-before-<date>`, unless you deleted it.
- **A backup could say `succeeded` and not be restorable, or miss rows**, when something in it needed a schema you left out, such as a trigger, or when a partition was in one. Such a backup, branch or export is now refused with `excluded_schema_needed`. Make new backups: one that misses rows restores without an error. A branch made with alpha.1 can miss them too.
- **`promote` also asks without that setting**, when `main` has a schema the branch does not have, as with many imported branches. A script that promotes one must send `accept_lost_schemas`.

## Limits

- **A branch is a whole copy.** It takes the time and the disk space of the database it is made from, on the same server. For a large database, use `"data": false`.
- **A copy is made by `pg_dump` as the owner.** The owner must be able to read everything in it. In the copy, all objects belong to the owner. Schemas it may not read, or that another role must own, can be left out with [`DATABASES_EXCLUDE_SCHEMAS`](docs/configuration.md#branches-and-copies), as long as nothing else needs them. They are then missing in every branch and backup, and `promote` goes on without them only when you name each one.
- **An extension must be one the owner may create**, which PostgreSQL calls trusted. A database that uses another, such as PostGIS, cannot be copied by a login that is not a superuser. Most providers allow more.
- **A migration runs in one transaction.** `create index concurrently`, `vacuum` and other statements that refuse one cannot run.
- **The trial runs on empty tables.** It does not show how long a migration takes, or that existing rows break a new constraint. Then the migration fails, and changes nothing.
- **Change the schema only with migrations.** After a change made another way, open proposals must be made again. `diff` shows it, but `merge` does not carry it.
- **Merging does not resolve conflicts.** The branch's migrations run on the parent as they were written, or fail there.
- **`promote` leaves later writes behind.** Everything written to `main` after the branch or the backup was made is missing in the new `main`, and all rows are when the branch was made with `"data": false` or imported. They stay in `main-before-<date>`, and pgorchard does not merge it. To lose nothing, stop your app, make the copy, and promote it before you start the app again.
- **`promote` closes every connection** to both databases. A transaction that was still open is undone, and your app gets an error and must connect again.
- **Not everything is copied.** Publications, subscriptions, replication slots, settings of one role in one database, and database settings that only a superuser may set are not copied.
- **There is no point-in-time recovery.** You can go back to a backup, not to a moment between two.
- **Run one server for one database.** A second one can take over when the first is gone, but a running copy does not survive a restart of the server: it is shown as `interrupted`.
- **There is no web interface, and no connection pooler.**
- **Tested on PostgreSQL 18**, and by hand on 17.

## When to use something else

| If you want | Look at |
|---|---|
| Instant branches that share storage | [Neon](https://github.com/neondatabase/neon), or [DBLab](https://github.com/postgres-ai/database-lab-engine) |
| Point-in-time recovery and incremental backups | [pgBackRest](https://pgbackrest.org) or [Barman](https://pgbarman.org) |
| Migrations from files in your repository | [Atlas](https://atlasgo.io), [Flyway](https://github.com/flyway/flyway) or your framework's own |
| Schema changes without downtime | [pgroll](https://github.com/xataio/pgroll) |
| A REST API for your app's users | [PostgREST](https://postgrest.org) |

pgorchard is for a small or middle-sized database on a server you have, when you want branches, reviewed changes and backups behind one small API.

## Development

You need [Bun](https://bun.sh) 1.4.2 or later and Docker.

```sh
bun install
bun run typecheck
bun run lint
bun run test         # starts and removes its own containers; uses ports 3926 to 3928
bun run build        # builds the client into client/dist
bun run migrations   # writes the SQL for a change in server/schema/tables.ts
```

To run it from this folder, built from the source. The script writes the keys to `.env`:

```sh
sh scripts/setup.sh
docker compose up -d --build --wait
```

`docker compose down --volumes` removes that again.

## License

[Apache-2.0](LICENSE).
