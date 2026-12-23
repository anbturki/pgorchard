import type { Store } from "../adapters/store";
import { shownBranch, shownProposal } from "../adapters/store-rows";
import type { RowPosition } from "../adapters/table-rows";
import type { Backups } from "../application/backups";
import type { Branches } from "../application/branches";
import { requireAgreement } from "../application/confirmation";
import type { Migrations } from "../application/migrations";
import type { Rows } from "../application/rows";
import type { ExportFormat } from "../constants";
import { AppError, found } from "../errors";
import {
  applyInput,
  backupInput,
  branchInput,
  branchName,
  exportFormat,
  idSchema,
  importInput,
  mergeInput,
  migrationInput,
  postgresName,
  promotion,
  restoreInput,
  rowChange,
  rowPosition,
  rowsInput,
  rowsRemoval,
  sqlInput,
} from "./model";
import {
  afterOf,
  cursorOf,
  jsonBody,
  limitOf,
  pageOf,
  parsed,
} from "./request-reader";
import {
  accepted,
  adminOnly,
  type Call,
  created,
  noContent,
  pageResponse,
  type Route,
  readable,
} from "./router";

const MAX_SMALL_BODY_BYTES = 65_536;

export interface RoutesDeps {
  readonly store: Store;
  readonly branches: Branches;
  readonly migrations: Migrations;
  readonly backups: Backups;
  readonly rows: Rows;
  readonly maxRequestBytes: number;
}

const isId = (value: string) => idSchema.safeParse(value).success;
const isVersion = (value: string) => /^[1-9]\d{0,8}$/.test(value);
const branchOf = (call: Call) =>
  parsed(branchName, call.part("branch"), "branch");
const idOf = (call: Call) => parsed(idSchema, call.part("id"), "id");
const tableOf = (call: Call) => ({
  schema: parsed(postgresName, call.part("schema"), "schema"),
  name: parsed(postgresName, call.part("table"), "table"),
});

function isFlag(query: URLSearchParams, name: string, fallback: boolean) {
  const value = query.get(name);
  if (value === null) return fallback;
  if (value === "true" || value === "false") return value === "true";
  throw new AppError("invalid_request", {
    param: name,
    detail: `\`${name}\` is true or false.`,
  });
}

function branchRoutes({ store, branches }: RoutesDeps): readonly Route[] {
  return [
    {
      path: "/v1/branches",
      methods: {
        GET: readable(async ({ query }) => {
          const page = await store.branches(pageOf(query, isId));
          return pageResponse({ ...page, data: page.data.map(shownBranch) });
        }),
        POST: adminOnly(async ({ request }) =>
          accepted(
            await branches.create(
              await jsonBody(request, branchInput, MAX_SMALL_BODY_BYTES),
            ),
          ),
        ),
      },
    },
    {
      path: "/v1/branches/:branch",
      methods: {
        GET: readable(async (call) =>
          Response.json(shownBranch(await branches.get(branchOf(call)))),
        ),
        DELETE: adminOnly(async (call) =>
          accepted(
            await branches.remove(branchOf(call), call.query.get("confirm")),
          ),
        ),
      },
    },
    {
      path: "/v1/branches/:branch/promote",
      methods: {
        POST: adminOnly(async (call) => {
          const input = await jsonBody(
            call.request,
            promotion,
            MAX_SMALL_BODY_BYTES,
          );
          return accepted(await branches.promote(branchOf(call), input));
        }),
      },
    },
    {
      path: "/v1/branches/:branch/diff",
      methods: {
        GET: readable(async (call) =>
          Response.json({ data: await branches.diff(branchOf(call)) }),
        ),
      },
    },
  ];
}

function migrationRoutes(deps: RoutesDeps): readonly Route[] {
  const { migrations, maxRequestBytes } = deps;
  return [
    {
      path: "/v1/branches/:branch/migrations",
      methods: {
        GET: readable(async (call) =>
          pageResponse(
            await migrations.history(
              branchOf(call),
              pageOf(call.query, isVersion),
            ),
          ),
        ),
        POST: adminOnly(async (call) =>
          created(
            await migrations.propose(
              branchOf(call),
              await jsonBody(call.request, migrationInput, maxRequestBytes),
            ),
          ),
        ),
      },
    },
    {
      path: "/v1/branches/:branch/merge",
      methods: {
        POST: adminOnly(async (call) => {
          const { name } = await jsonBody(
            call.request,
            mergeInput,
            MAX_SMALL_BODY_BYTES,
          );
          return created(await migrations.merge(branchOf(call), name));
        }),
      },
    },
  ];
}

function proposalRoutes({
  store,
  branches,
  migrations,
}: RoutesDeps): readonly Route[] {
  return [
    {
      path: "/v1/proposals",
      methods: {
        GET: readable(async ({ query }) => {
          const name = query.get("branch");
          const branch =
            name === null
              ? null
              : await branches.get(parsed(branchName, name, "branch"));
          const page = await store.proposals(
            pageOf(query, isId),
            branch?.id ?? null,
          );
          return pageResponse({ ...page, data: page.data.map(shownProposal) });
        }),
      },
    },
    {
      path: "/v1/proposals/:id",
      methods: {
        GET: readable(async (call) =>
          Response.json(await migrations.proposal(idOf(call))),
        ),
      },
    },
    {
      path: "/v1/proposals/:id/apply",
      methods: {
        POST: adminOnly(async (call) =>
          accepted(
            await migrations.apply(
              idOf(call),
              await jsonBody(call.request, applyInput, MAX_SMALL_BODY_BYTES),
            ),
          ),
        ),
      },
    },
    {
      path: "/v1/proposals/:id/discard",
      methods: {
        POST: adminOnly(async (call) => {
          await migrations.discard(idOf(call));
          return noContent();
        }),
      },
    },
  ];
}

const EXPORT_TYPES: Readonly<Record<ExportFormat, string>> = {
  sql: "application/sql",
  custom: "application/octet-stream",
};
const EXPORT_ENDINGS: Readonly<Record<ExportFormat, string>> = {
  sql: "sql",
  custom: "dump",
};

const download = (
  bytes: ReadableStream<Uint8Array>,
  type: string,
  filename: string,
) =>
  new Response(bytes, {
    headers: {
      "content-type": type,
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
    },
  });

function backupRoutes({ store, backups }: RoutesDeps): readonly Route[] {
  return [
    {
      path: "/v1/backups",
      methods: {
        GET: readable(async ({ query }) =>
          pageResponse(await store.backups(pageOf(query, isId))),
        ),
        POST: adminOnly(async ({ request }) => {
          const body = await jsonBody(
            request,
            backupInput,
            MAX_SMALL_BODY_BYTES,
          );
          return accepted(await backups.create(body.branch));
        }),
      },
    },
    {
      path: "/v1/backups/:id",
      methods: {
        GET: readable(async (call) =>
          Response.json(
            found(await store.backup(idOf(call)), "backup_not_found"),
          ),
        ),
        DELETE: adminOnly(async (call) =>
          accepted(await backups.remove(idOf(call), call.query.get("confirm"))),
        ),
      },
    },
    {
      path: "/v1/backups/:id/file",
      methods: {
        GET: adminOnly(async (call) => {
          const id = idOf(call);
          return download(
            await backups.file(id),
            EXPORT_TYPES.custom,
            `${id}.dump`,
          );
        }),
      },
    },
    {
      path: "/v1/backups/:id/restore",
      methods: {
        POST: adminOnly(async (call) =>
          accepted(
            await backups.restore(
              idOf(call),
              await jsonBody(call.request, restoreInput, MAX_SMALL_BODY_BYTES),
            ),
          ),
        ),
      },
    },
  ];
}

function transferRoutes({ backups }: RoutesDeps): readonly Route[] {
  return [
    {
      path: "/v1/imports",
      methods: {
        POST: adminOnly(async ({ request }) =>
          accepted(
            await backups.import(
              await jsonBody(request, importInput, MAX_SMALL_BODY_BYTES),
            ),
          ),
        ),
      },
    },
    {
      path: "/v1/branches/:branch/export",
      methods: {
        GET: adminOnly(async (call) => {
          const { query, request } = call;
          const branch = branchOf(call);
          const format = parsed(
            exportFormat,
            query.get("format") ?? "sql",
            "format",
          );
          const bytes = await backups.export(
            branch,
            format,
            !isFlag(query, "data", true),
            request.signal,
          );
          return download(
            bytes,
            EXPORT_TYPES[format],
            `${branch}.${EXPORT_ENDINGS[format]}`,
          );
        }),
      },
    },
  ];
}

function sqlRoutes({ rows, maxRequestBytes }: RoutesDeps): readonly Route[] {
  return [
    {
      path: "/v1/branches/:branch/sql",
      methods: {
        POST: readable(async (call) => {
          const input = await jsonBody(call.request, sqlInput, maxRequestBytes);
          if (input.write === true && call.access !== "admin") {
            throw new AppError("admin_key_required");
          }
          return Response.json(await rows.sql(branchOf(call), input));
        }),
      },
    },
    {
      path: "/v1/branches/:branch/tables",
      methods: {
        GET: readable(async (call) =>
          Response.json({ data: await rows.tables(branchOf(call)) }),
        ),
      },
    },
    {
      path: "/v1/branches/:branch/tables/:schema/:table",
      methods: {
        GET: readable(async (call) =>
          Response.json(await rows.table(branchOf(call), tableOf(call))),
        ),
      },
    },
  ];
}

function positionOf(query: URLSearchParams): RowPosition | null {
  const text = afterOf(query, (after) => {
    try {
      return rowPosition.safeParse(JSON.parse(after)).success;
    } catch {
      return false;
    }
  });
  return text === null ? null : rowPosition.parse(JSON.parse(text));
}

function rowRoutes({ rows, maxRequestBytes }: RoutesDeps): readonly Route[] {
  return [
    {
      path: "/v1/branches/:branch/tables/:schema/:table/rows",
      methods: {
        GET: readable(async (call) => {
          const page = await rows.page(
            branchOf(call),
            tableOf(call),
            limitOf(call.query),
            positionOf(call.query),
          );
          return Response.json({
            data: page.rows,
            next_cursor: page.next && cursorOf(JSON.stringify(page.next)),
          });
        }),
        POST: adminOnly(async (call) => {
          const body = await jsonBody(call.request, rowsInput, maxRequestBytes);
          return created({
            data: await rows.insert(branchOf(call), tableOf(call), body.rows),
          });
        }),
        PATCH: adminOnly(async (call) => {
          const body = await jsonBody(call.request, rowChange, maxRequestBytes);
          return Response.json(
            await rows.update(branchOf(call), tableOf(call), body),
          );
        }),
      },
    },
    {
      path: "/v1/branches/:branch/tables/:schema/:table/rows/delete",
      methods: {
        POST: adminOnly(async (call) => {
          const { keys, confirm } = await jsonBody(
            call.request,
            rowsRemoval,
            maxRequestBytes,
          );
          requireAgreement(confirm, [
            {
              code: "removes_rows",
              detail: `This removes ${keys.length} rows.`,
              statement: null,
            },
          ]);
          await rows.remove(branchOf(call), tableOf(call), keys);
          return noContent();
        }),
      },
    },
  ];
}

function operationRoutes({ store }: RoutesDeps): readonly Route[] {
  return [
    {
      path: "/v1/operations",
      methods: {
        GET: readable(async ({ query }) =>
          pageResponse(await store.operations(pageOf(query, isId))),
        ),
      },
    },
    {
      path: "/v1/operations/:id",
      methods: {
        GET: readable(async (call) =>
          Response.json(
            found(await store.operation(idOf(call)), "operation_not_found"),
          ),
        ),
      },
    },
  ];
}

export const createRoutes = (deps: RoutesDeps): readonly Route[] =>
  [
    branchRoutes,
    migrationRoutes,
    proposalRoutes,
    backupRoutes,
    transferRoutes,
    sqlRoutes,
    rowRoutes,
    operationRoutes,
  ].flatMap((routesOf) => routesOf(deps));
