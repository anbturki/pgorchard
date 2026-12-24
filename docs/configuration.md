# Configuration

The server reads environment variables. It refuses to start on a wrong value and names the variable, never the value. An empty variable counts as not set.

| Variable | Default | |
|---|---|---|
| `DATABASES_OWNER_URL` | required | `postgres://user:password@host:port/database` of your app's database, as its owner. No query. |
| `DATABASES_MANAGER_URL` | required | The same server, with the [manager's login](../README.md#use-it-with-your-own-postgres) and its own database |
| `DATABASES_LOADER_URL` | required | The same server and your app's database, with the loader's login |
| `DATABASES_ADMIN_KEY` | required | At least 32 characters. Can do everything. |
| `DATABASES_READ_KEY` | none | At least 32 characters. Can read, and run read-only SQL. |
| `DATABASES_PORT` | `3920` | |
| `DATABASES_LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent` |

## Connection to Postgres

The connection is encrypted and the certificate is checked, except to the machine itself.

| Variable | Default | |
|---|---|---|
| `DATABASES_CA_FILE` | the system's | A PEM file with the authority that signed the server's certificate |
| `DATABASES_PLAINTEXT_HOSTS` | none | Hosts reached without encryption, separated by commas. Only for a private network. |
| `DATABASES_ALLOW_SUPERUSER` | `false` | Starts with a login that is a superuser, or may read files or run programs on the database host. Then so can both keys, and nothing below is checked either. |
| `DATABASES_ALLOW_DBLINK` | `false` | Works in a database whose owner, or a role it belongs to, may use `dblink`, a foreign data wrapper, server or table, may create such an extension, or belongs to `pg_create_subscription`. Then both keys can reach what those reach. Two things are not found by this check: a function that a superuser wrote for the owner, and a provider's own rule that lets the owner create such an extension. One statement could then create and use it. |

Connect to Postgres itself, not to a pooler: pgorchard sets options on each connection that a pooler may drop.

## Branches and copies

| Variable | Default | |
|---|---|---|
| `DATABASES_EXCLUDE_SCHEMAS` | none | Schemas left out of branches, backups and exports, separated by commas. When something in another schema needs one of them, such as a trigger whose function is there, the copy is refused with `excluded_schema_needed`: it could not be restored. So is one in which a kept table would miss the rows of a partition left out; a copy without rows is made, and lacks that partition. Not found by this check: a function that names such a schema only in its text, and is called while a copy is loaded, by a check constraint, an index or a materialized view. Try a restore. |
| `DATABASES_TRUSTED_ROLES` | none | Other logins, separated by commas, whose tables, types and functions may be copied. Their code then runs as the owner, as if the owner had written it. |
| `DATABASES_MAX_OPERATIONS` | `4` | Copies, migrations, backups and restores at the same moment |
| `DATABASES_COPY_TIMEOUT_MS` | `21600000` | Six hours. After it an operation is ended. |

## Backups

| Variable | Default | |
|---|---|---|
| `DATABASES_BACKUP_STORE` | `disk` | `disk` or `s3` |
| `DATABASES_BACKUP_DIR` | `/backups` | A folder the server can write, on a volume that outlives the container. It runs as user 1000. |
| `DATABASES_S3_BUCKET` | none | Required with `s3`. Not public. Let no one else write to it: a restore checks the file before and while Postgres reads it, so one swapped in between is refused at the end, but its code has run as the loader by then. |
| `DATABASES_S3_ENDPOINT` | Amazon S3 | For any other S3-compatible store |
| `DATABASES_S3_REGION` | `us-east-1` | |
| `DATABASES_S3_PREFIX` | none | Put before each file's name. Ends with `/`. |
| `DATABASES_S3_ACCESS_KEY_ID`, `DATABASES_S3_SECRET_ACCESS_KEY` | none | May read, write, list and delete in the bucket |

## Imports

| Variable | Default | |
|---|---|---|
| `DATABASES_IMPORT_PRIVATE_HOSTS` | none | `host:port` pairs, separated by commas, that an import may reach at a private address. Written as in the import's URL. |

## Requests

| Variable | Default | |
|---|---|---|
| `DATABASES_STATEMENT_TIMEOUT_MS` | `30000` | For the SQL and table calls |
| `DATABASES_MIGRATION_TIMEOUT_MS` | `600000` | For each statement of a migration |
| `DATABASES_LOCK_TIMEOUT_MS` | `5000` | How long a statement waits for a lock before it fails, so a migration cannot hold up your app for long |
| `DATABASES_MAX_SESSIONS` | `10` | SQL and table calls at the same moment. Give the container 1 GB of memory for ten, and more for more. |
| `DATABASES_MAX_REQUEST_BYTES` | `10485760` | |
| `DATABASES_SHUTDOWN_TIMEOUT_MS` | `30000` | How long a stopping server waits for its operations. Give the container a little longer. |

`GET /healthz` answers while the process runs, and `GET /readyz` while it can reach its own database. Both need no key.
