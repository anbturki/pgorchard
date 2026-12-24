# HTTP API

Send a key with every call: `Authorization: Bearer <key>`. The admin key can make every call. The read key can make those marked **read**. Bodies and answers are JSON, ids are UUIDs, and times are in UTC.

- [Operations](#operations)
- [Branches](#branches)
- [Migrations](#migrations)
- [SQL](#sql)
- [Tables and rows](#tables-and-rows)
- [Backups](#backups)
- [Import and export](#import-and-export)
- [Lists](#lists)
- [Errors](#errors)

## Operations

Work that can take long answers `202` with an operation, and goes on by itself. Ask for the operation until its `state` is no longer `running`.

| Call | |
|---|---|
| `GET /v1/operations/<id>` | **read** |
| `GET /v1/operations` | **read** |

```json
{
  "id": "019b4f0e-6f43-7cc5-9a50-2f6d0f3c8b11",
  "kind": "create_branch",
  "state": "failed",
  "branch": "add-phones",
  "backup_id": null,
  "proposal_id": null,
  "error": { "code": "copy_failed", "detail": "pg_restore: error: ..." },
  "created_at": "2026-12-24T09:00:00.000Z",
  "finished_at": "2026-12-24T09:00:04.000Z"
}
```

`kind` is `create_branch`, `delete_branch`, `promote_branch`, `apply_migration`, `create_backup`, `delete_backup`, `restore_backup` or `import_database`. `state` is `running`, `succeeded` or `failed`.

A branch that is being changed takes no second operation, and one that is being copied can only be copied: the call is refused with `branch_busy`.

## Branches

`main` is the database you gave the server. Every other branch is a database of its own on the same server.

| Call | |
|---|---|
| `GET /v1/branches`, `GET /v1/branches/<branch>` | **read** |
| `POST /v1/branches` | Copies a branch. `202` |
| `GET /v1/branches/<branch>/diff` | **read.** How the schema differs from the parent's |
| `POST /v1/branches/<branch>/promote` | Puts the branch in the place of `main`. `202` |
| `DELETE /v1/branches/<branch>?confirm=<branch>` | Deletes the branch and its database. `202` |

To make one:

| Field | |
|---|---|
| `name` | Up to 63 lower-case letters, digits, dots, hyphens and underscores |
| `parent` | Default `main` |
| `data` | `false` copies the schema without the rows. Default `true` |

A branch has `id`, `name`, `origin`, `state`, `database`, `parent`, `fork_version`, `data` and `created_at`. Connect your app to the Postgres database named in `database`, with the login it already has. `origin` is `main`, `branch`, `backup`, `import` or `replaced`; `state` is `creating`, `ready` or `failed`. Delete a failed one to use its name again. `data` is `false` when the branch was made without rows, or from a branch that was.

**Promote** takes `{"confirm": "<branch>", "accept_lost_writes": true}`. The branch's database gets the name of the main one, so your app needs no new address. The old one stays as the branch `main-before-<date>`.

- **Later writes are left behind.** The new `main` has the rows of the branch and no others. What was written to `main` after the branch or its backup was made is missing, and so is everything when the branch was made without rows or imported. It stays in `main-before-<date>`. Without `accept_lost_writes`, the call is refused with `confirmation_required` and says so.
- **Schemas can be missing.** A schema of `main` that the branch does not have, or that [copies leave out](configuration.md#branches-and-copies), is not in the new `main`, and whatever uses it stops working. The call is refused with `confirmation_required`, names them, and goes on once all of them are in `accept_lost_schemas`, such as `["auth", "search"]`. They stay in `main-before-<date>`.
- **Every connection to both is closed.** A transaction still open is undone. Your app must connect again.

Who may connect is carried over, and so are the database's settings, except those only a superuser may set: the server's log names them.

## Migrations

A migration is proposed, looked at, and applied. The history is kept in the database itself, in the schema `pgorchard`.

| Call | |
|---|---|
| `GET /v1/branches/<branch>/migrations` | **read.** What was applied, newest first |
| `POST /v1/branches/<branch>/migrations` | Proposes `{"name", "sql"}`. `201` and the proposal |
| `POST /v1/branches/<branch>/merge` | Proposes the branch's own migrations on its parent. The body may hold a `name`. `201` and the proposal |
| `GET /v1/proposals`, `GET /v1/proposals/<id>` | **read.** `?branch=` lists one branch's |
| `POST /v1/proposals/<id>/apply` | `{"checksum", "confirm"}`. `202` |
| `POST /v1/proposals/<id>/discard` | `204` |

`sql` may hold many statements. They run in one transaction, all or none, with `search_path` set to `public`. A statement that would begin or end a transaction is refused.

The trial of a proposal runs on an empty copy of the branch's schema and is undone. A statement on a role or a database can lock it on the live server until the trial ends. A proposal holds the text and what the trial did:

| Field | |
|---|---|
| `checksum` | SHA-256 of `sql`. Send it back to apply exactly this text. |
| `changes` | What was `added`, `removed` or `changed`, each with its definition `before` and `after` |
| `warnings` | Why it asks for confirmation: each a `code`, a `detail` and the number of the `statement` |
| `check_error` | Why the trial failed or could not be made, or `null` |
| `base_version` | The branch's version it was made for. After another migration, or any other change of the branch's schema since the review or while the script runs, `apply` fails with `proposal_outdated`. The database's own settings are not part of its schema. |
| `state` | `open`, `applied` or `discarded` |

It also has `id`, `branch`, `name`, `source_branch`, `source_version`, `applied_version` and `created_at`.

With any warning, `apply` needs `"confirm": true`. The codes are `removes_rows`, `changes_all_rows`, `runs_code`, `drops_object`, `removes_table`, `removes_column`, `changes_column_type`, `changes_access`, `changes_server` (roles or databases, which the trial undoes and does not show) and `check_failed`.

## SQL

`POST /v1/branches/<branch>/sql` runs one statement. **read**, unless `write` is `true`.

| Field | |
|---|---|
| `sql` | One statement, up to 1,000,000 characters |
| `params` | Values for `$1`, `$2` and so on |
| `write` | Without it, the statement runs in a read-only transaction |
| `confirm` | Needed to write with a `delete`, `truncate` or `merge`, an `update` without `where`, a `do`, `call` or `explain` |
| `max_rows` | 1 to 10,000. Default 1,000 |

```json
{
  "columns": [{ "name": "id", "type": "integer" }],
  "rows": [[1], [2]],
  "affected_rows": null,
  "truncated": false
}
```

Rows are lists in the order of `columns`. Numbers that JSON may not hold exactly, such as `bigint` and `numeric`, are strings, and so are dates. Rows are left out once an answer holds 10 MB, and `truncated` says so.

This call, migrations and calls for rows run as the owner of the database. They are refused with `owner_reaches_server` when that login may use something that leaves the database: files on the host, `dblink`, or a foreign data wrapper, server or table. A migration is checked again after each of its statements. The [configuration](configuration.md#connection-to-postgres) can accept it.

The schema is changed with migrations, so a statement such as `create` or `alter` is refused here. The confirmation guards against accidents. It reads the statement's own words, and cannot know what a function or a trigger does.

## Tables and rows

| Call | |
|---|---|
| `GET /v1/branches/<branch>/tables` | **read.** Tables and views, with an estimate of their rows |
| `GET .../tables/<schema>/<table>` | **read.** Columns, primary key, constraints, indexes and policies |
| `GET .../tables/<schema>/<table>/rows` | **read.** A [list](#lists), in the order of the primary key |
| `POST .../rows` | `{"rows": [{...}]}`, at most 1,000. `201` and the rows as stored |
| `PATCH .../rows` | `{"key": {...}, "values": {...}}` changes one row, and answers it |
| `POST .../rows/delete` | `{"keys": [{...}], "confirm": true}`, at most 1,000. All are deleted, or none. `204` |

`key` names every column of the primary key. A table without one can be read and added to; change its rows with SQL.

## Backups

| Call | |
|---|---|
| `GET /v1/backups`, `GET /v1/backups/<id>` | **read** |
| `POST /v1/backups` | `{"branch"}`. `202`; the operation's `backup_id` names it |
| `POST /v1/backups/<id>/restore` | `{"name", "permissions"}` restores into a new branch. `202` |
| `GET /v1/backups/<id>/file` | The file, for `pg_restore`. Compare its SHA-256 yourself. |
| `DELETE /v1/backups/<id>?confirm=<id>` | `202` |

A backup has `id`, `branch`, `state`, `bytes`, `sha256`, `data` and `created_at`. A file that no longer has its checksum is refused with `backup_damaged`.

`"permissions": false` leaves out grants. Use it on a server that does not have the same roles. A right you took back by hand on an extension's function is lost as well. Then only the owner can use what is in the branch, functions included, until you grant more.

## Import and export

`POST /v1/imports` copies a database from another server into a new branch, and answers `202`.

| Field | |
|---|---|
| `name` | The new branch |
| `source_url` | `postgres://user:password@host:port/database`, without a query. Used once and not kept |
| `tls` | `verify` checks the certificate and the name, and is the default. `encrypt` does not check them. `off` is plain. |
| `schemas` | Copies only these |

Owners and grants of the source are not carried over: only the owner can use what is in the branch, functions included, until you grant more. The source may be PostgreSQL 9.2 to 18. An address that is not public is refused, unless [the operator allows it](configuration.md#imports). The source's own `pgorchard` schema is left out. Imports and restores run one after another, so one that hangs holds up the others until [its time is over](configuration.md#branches-and-copies). Import only from a database you trust: its code becomes part of the branch.

`GET /v1/branches/<branch>/export` downloads a dump. `format` is `sql` (the default) or `custom`, for `pg_restore`. `data=false` leaves the rows out. The answer starts before the dump is whole: if the connection breaks off, throw the file away.

## Lists

A list takes `limit`, from 1 to 100 and 20 by default, and `cursor`. It answers `{"data": [...], "next_cursor": "..."}`, newest first. Send `next_cursor` back as `cursor` for the next page; it is `null` on the last. `diff` and `tables` answer everything at once, as `{"data": [...]}`.

## Errors

Every refusal is `application/problem+json` with a stable `code`, a `detail` in words, and `param` when one value is at fault. The `x-request-id` header finds the call in the server's log.

```json
{
  "status": 409,
  "code": "confirmation_required",
  "detail": "This removes rows. Send `confirm: true` to go on.",
  "param": "confirm"
}
```

| Status | `code` |
|---|---|
| 400 | `invalid_request` |
| 401 | `invalid_api_key` |
| 403 | `admin_key_required` |
| 404 | `not_found`, `branch_not_found`, `proposal_not_found`, `backup_not_found`, `operation_not_found`, `table_not_found`, `row_not_found` |
| 405 | `method_not_allowed` |
| 408 | `request_timeout` |
| 409 | `branch_exists`, `branch_not_ready`, `branch_busy`, `branch_is_main`, `branch_has_children`, `branch_has_no_parent`, `nothing_to_merge`, `proposal_not_open`, `proposal_outdated`, `checksum_mismatch`, `confirmation_required`, `table_has_no_key`, `backup_not_ready`, `backup_damaged`, `database_in_use` |
| 413 | `request_too_large` |
| 422 | `statement_failed`, `statement_not_allowed`, `schema_change_not_allowed`, `import_address_refused`, `copy_failed`, `untrusted_objects`, `excluded_schema_needed`, `owner_reaches_server` |
| 429 | `too_many_requests`, `too_many_operations` |
| 500 | `internal` |
| 503 | `unavailable`, `interrupted` |

An operation that failed carries the same `code` and `detail` in its `error`.

There are no idempotency keys. When the answer to a call was lost, look at the branch, proposal or list of operations before you repeat it. A proposal is applied once, however often it is asked for.
