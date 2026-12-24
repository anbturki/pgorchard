import { expect, setDefaultTimeout, test } from "bun:test";
import type { DatabaseClient, Migration } from "../../client/src/index";
import {
  adminKey,
  app,
  codeOf,
  direct,
  done,
  inContainer,
  reader,
  restart,
  serverUrl,
  shop,
  shopUrl,
  variable,
} from "./stack";

setDefaultTimeout(60_000);

const CUSTOMERS = { schema: "public", table: "customers" } as const;
const PRODUCTS = { schema: "public", table: "products" } as const;

async function migrate(
  client: DatabaseClient,
  branch: string,
  name: string,
  sql: string,
): Promise<Migration | undefined> {
  const { id, checksum } = await client.branch(branch).propose({ name, sql });
  await done(client, client.proposals.apply(id, { checksum, confirm: true }));
  return (await client.branch(branch).migrations()).data[0];
}

async function columnsOf(client: DatabaseClient, branch: string) {
  const { columns } = await client.branch(branch).table(CUSTOMERS);
  return columns.map(({ name }) => name);
}

const post = (path: string, body: unknown, key = adminKey) =>
  fetch(`${serverUrl}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });

test("a schema change is tried on a branch, reviewed and merged into main", async () => {
  await done(app, app.branches.create({ name: "phones" }));
  const branch = app.branch("phones");
  const main = app.branch("main");

  const [added] = (await branch.insert(CUSTOMERS, [{ name: "Linus" }])).data;
  expect(added).toMatchObject({ id: 3, name: "Linus", email: null });
  expect((await main.rows(CUSTOMERS)).data).toHaveLength(2);

  const applied = await migrate(
    app,
    "phones",
    "add phones",
    "alter table customers add column phone text;\ncreate index on customers (phone);",
  );
  expect(applied).toMatchObject({ version: 1, name: "add phones" });
  expect((await branch.diff()).data).toContainEqual(
    expect.objectContaining({ change: "added", kind: "column", name: "phone" }),
  );
  expect(await columnsOf(app, "main")).not.toContain("phone");

  const proposal = await branch.merge();
  expect(proposal).toMatchObject({
    branch: "main",
    source_branch: "phones",
    state: "open",
    check_error: null,
    warnings: [],
  });
  expect(proposal.changes).toContainEqual(
    expect.objectContaining({ change: "added", kind: "column", name: "phone" }),
  );
  const rival = await main.propose({
    name: "rival",
    sql: "alter table customers add column fax text",
  });
  expect(
    await codeOf(app.proposals.apply(proposal.id, { checksum: "other" })),
  ).toBe("checksum_mismatch");
  await done(
    app,
    app.proposals.apply(proposal.id, { checksum: proposal.checksum }),
  );

  expect(await columnsOf(app, "main")).toContain("phone");
  expect((await main.rows(CUSTOMERS)).data).toHaveLength(2);
  expect((await branch.diff()).data).toEqual([]);
  expect(await codeOf(branch.merge())).toBe("nothing_to_merge");
  expect(
    await codeOf(
      done(app, app.proposals.apply(rival.id, { checksum: rival.checksum })),
    ),
  ).toBe("proposal_outdated");
  expect(await columnsOf(app, "main")).not.toContain("fax");

  const reviewed = await branch.propose({
    name: "after the review",
    sql: "create view emails as select email from customers",
  });
  const { database } = await branch.get();
  const change = (sql: string) => direct("app_owner", database, sql);
  const outcomeOf = ({ id, checksum }: { id: string; checksum: string }) =>
    codeOf(done(app, app.proposals.apply(id, { checksum, confirm: true })));
  await change("create rule r as on insert to customers do instead nothing");
  expect(await outcomeOf(reviewed)).toBe("proposal_outdated");

  const slow = await branch.propose({
    name: "slow",
    sql: "select pg_sleep(1.5); create view emails as select email from customers",
  });
  const running = outcomeOf(slow);
  await Bun.sleep(700);
  await change("drop rule r on customers");
  expect(await running).toBe("proposal_outdated");
  expect((await branch.migrations()).data).toHaveLength(1);

  const exported = await new Response(await main.export()).text();
  expect(exported).toContain("CREATE TABLE public.customers");
  expect(exported).toContain("ada@example.com");
});

test("nothing is destroyed without being confirmed, and a script cannot leave its transaction", async () => {
  await done(app, app.branches.create({ name: "careful", data: false }));
  const branch = app.branch("careful");
  expect((await branch.rows(CUSTOMERS)).data).toEqual([]);
  await branch.insert(CUSTOMERS, [{ name: "Ada" }, { name: "Grace" }]);

  const asked = "confirmation_required";
  expect(await codeOf(branch.delete("main"))).toBe(asked);
  expect(await codeOf(branch.promote({ confirm: "" }))).toBe(asked);
  const empty = await branch.promote({ confirm: "careful" }).catch(String);
  expect(empty).toContain("made without the rows");
  for (const sql of [
    "delete from customers",
    "update customers set name = 'x'",
  ]) {
    expect(await codeOf(branch.sql({ sql, write: true }))).toBe(asked);
  }
  const removal = await post(
    "/v1/branches/careful/tables/public/customers/rows/delete",
    { keys: [{ id: 1 }] },
  );
  expect(removal.status).toBe(409);
  const drop = await branch.propose({
    name: "drop names",
    sql: "alter table customers drop column name",
  });
  expect(drop.warnings.map(({ code }) => code)).toContain("removes_column");
  expect(
    await codeOf(app.proposals.apply(drop.id, { checksum: drop.checksum })),
  ).toBe(asked);
  expect((await branch.rows(CUSTOMERS)).data).toHaveLength(2);

  expect(
    await codeOf(
      branch.propose({ name: "x", sql: "drop table customers; commit" }),
    ),
  ).toBe("statement_not_allowed");
  expect(
    await codeOf(
      branch.sql({ sql: "commit\u00a0", write: true, confirm: true }),
    ),
  ).toBe("schema_change_not_allowed");
  const hidden = await branch.propose({
    name: "hidden commit",
    sql: "drop table customers; do $$ begin commit; end $$",
  });
  expect(hidden.check_error).not.toBeNull();
  expect(
    await codeOf(
      done(
        app,
        app.proposals.apply(hidden.id, {
          checksum: hidden.checksum,
          confirm: true,
        }),
      ),
    ),
  ).toBe("statement_failed");
  expect((await branch.rows(CUSTOMERS)).data).toHaveLength(2);

  const shared = await branch.propose({
    name: "a setting of every session",
    sql: "alter database app set work_mem = '3MB'; alter role app_owner set work_mem = '3MB'",
  });
  expect(shared.check_error).toBeNull();
  expect(shared.warnings.map(({ code }) => code)).toEqual([
    "changes_server",
    "changes_server",
  ]);
  expect(await direct("app_owner", "app", "show work_mem")).toEqual([
    { work_mem: "4MB" },
  ]);

  await branch.deleteRows(CUSTOMERS, { keys: [{ id: 1 }], confirm: true });
  expect((await branch.rows(CUSTOMERS)).data).toHaveLength(1);
  await done(app, branch.delete("careful"));
  expect(await codeOf(branch.get())).toBe("branch_not_found");
});

test("a backup is restored beside main and takes its place, on disk and on S3", async () => {
  async function loseAndRecover(
    client: DatabaseClient,
    table: typeof CUSTOMERS | typeof PRODUCTS,
  ) {
    const main = client.branch("main");
    const before = (await main.rows(table)).data;
    expect(before.length).toBeGreaterThan(0);
    const { backup_id } = await done(client, client.backups.create("main"));
    const id = backup_id ?? "";
    await main.sql({
      sql: `delete from ${table.table}`,
      write: true,
      confirm: true,
    });
    await done(client, client.backups.restore(id, { name: "restored" }));
    expect((await main.rows(table)).data).toEqual([]);
    const restored = client.branch("restored");
    const silent = await restored
      .promote({ confirm: "restored" })
      .catch(String);
    expect(silent).toContain("stays behind in the branch");
    await done(
      client,
      restored.promote({ confirm: "restored", accept_lost_writes: true }),
    );
    expect((await main.rows(table)).data).toEqual(before);
    const names = (await client.branches.list()).data.map(({ name }) => name);
    expect(names.some((name) => name.startsWith("main-before-"))).toBe(true);
    return { id, before };
  }

  const { id, before } = await loseAndRecover(app, CUSTOMERS);
  await loseAndRecover(shop, PRODUCTS);

  await done(shop, shop.branches.create({ name: "bare", data: false }));
  const promoted = async (name: string) => {
    await done(
      shop,
      shop.branch(name).promote({ confirm: name, accept_lost_writes: true }),
    );
    const { data } = await shop.branches.list();
    return data.map((branch) => [branch.origin, branch.data, branch.name]);
  };
  const [aside] = (await promoted("bare")).filter(([, data]) => data === true);
  expect(aside?.[0]).toBe("replaced");
  expect(await promoted(String(aside?.[2]))).toContainEqual([
    "main",
    true,
    "main",
  ]);
  const own = await direct("app_owner", "app", "select id from customers");
  expect(own).toHaveLength(before.length);

  await inContainer(
    "server",
    "sh",
    "-c",
    "for f in /backups/*; do printf x >> $f; done",
  );
  expect(
    await codeOf(done(app, app.backups.restore(id, { name: "damaged" }))),
  ).toBe("backup_damaged");
  expect(await codeOf(app.backups.delete(id, ""))).toBe(
    "confirmation_required",
  );
  await done(app, app.backups.delete(id, id));
  expect(await codeOf(app.backups.get(id))).toBe("backup_not_found");
});

test("an import reaches only public addresses and those the operator listed", async () => {
  const login = `shop_owner:${variable("APP_DB_PASSWORD")}`;
  const from = (host: string) => ({
    name: "imported",
    source_url: `postgres://${login}@${host}/old_shop`,
    tls: "off" as const,
  });
  const refused = [
    "old-database:5432",
    "127.0.0.1:5432",
    "169.254.169.254:80",
    "[::ffff:127.0.0.1]:5432",
    "2130706433:5432",
  ];
  for (const host of refused) {
    expect(await codeOf(app.import(from(host)))).toBe("import_address_refused");
  }
  expect(await codeOf(shop.import(from("postgres:5432")))).toBe(
    "import_address_refused",
  );
  const good = from("old-database:5432");
  await Promise.all(
    ["imported", "imported-too"].map((name) =>
      done(shop, shop.import({ ...good, name })),
    ),
  );
  const orders = await shop
    .branch("imported")
    .rows({ schema: "sales", table: "orders" });
  expect(orders.data).toEqual([
    { id: 1, total: "10.50" },
    { id: 2, total: "20.25" },
  ]);
  const closed = await shop.branch("imported").sql({
    sql: "select has_function_privilege('guest', 'public.total_sold()', 'execute')",
  });
  expect(closed.rows).toEqual([[false]]);

  const { database } = await shop.branch("imported").get();
  const attempts = await direct(
    "shop_owner",
    database,
    "select ran_as, outcome, count(*)::int as times from sales.attempts group by 1, 2 order by 2",
  );
  expect(attempts).toEqual([
    { ran_as: "shop_loader", outcome: "42501", times: 5 },
    { ran_as: "shop_loader", outcome: "done", times: 4 },
  ]);
  for (const sql of [
    "select public.left_open()",
    "select public.hidden()",
    "select * from public.left_rows",
    "create function public.lower(int) returns int language sql as 'select 1'",
  ]) {
    expect(await direct("guest", database, sql).catch(String)).toContain(
      "permission denied",
    );
  }
  const [left] = await direct(
    "postgres",
    database,
    "select count(*)::int as things from pg_shdepend where refobjid = 'shop_loader'::regrole",
  );
  expect(left).toEqual({ things: 0 });
});

test("the read key reads and changes nothing", async () => {
  await done(app, app.branches.create({ name: "reading" }));
  await migrate(
    app,
    "reading",
    "a function that writes",
    "create function remove_all() returns void language sql as 'delete from customers'",
  );
  const branch = reader.branch("reading");
  const { rows } = await branch.sql({
    sql: "select count(*)::int from customers",
  });
  expect(rows[0]?.[0]).toBeGreaterThan(0);

  const tricks = [
    "select remove_all()",
    "with gone as (delete from customers returning 1) select * from gone",
    "select set_config('transaction_read_only', 'off', false), remove_all()",
  ];
  for (const sql of tricks) {
    expect(await codeOf(branch.sql({ sql }))).toBe("statement_failed");
  }
  expect(
    await codeOf(branch.sql({ sql: "commit; delete from customers" })),
  ).toBe("invalid_request");
  const refused = [
    branch.sql({ sql: "select 1", write: true }),
    branch.insert(CUSTOMERS, [{ name: "x" }]),
    branch.delete("reading"),
    branch.propose({ name: "x", sql: "select 1" }),
    branch.export(),
    reader.backups.create("main"),
  ];
  expect(await Promise.all(refused.map(codeOf))).toEqual(
    refused.map(() => "admin_key_required"),
  );
  expect((await fetch(`${serverUrl}/v1/branches`)).status).toBe(401);
  expect((await branch.rows(CUSTOMERS)).data.length).toBe(Number(rows[0]?.[0]));
});

test("a caller's SQL does not run as an owner who can leave the database", async () => {
  const main = app.branch("main");
  const sql = "create table reached (id int)";
  const select = () => codeOf(main.sql({ sql: "select 1" }));
  const { id, checksum } = await main.propose({ name: "before", sql });

  const ways = [
    [
      "grant execute on function pg_read_file(text) to app_owner",
      "revoke execute on function pg_read_file(text) from app_owner",
    ],
    [
      "create role etl; grant execute on function pg_read_file(text) to etl; grant etl to app_owner with inherit false",
      "drop owned by etl; drop role etl",
    ],
    [
      "grant pg_read_server_files to app_owner",
      "revoke pg_read_server_files from app_owner",
    ],
    [
      "grant pg_create_subscription to app_owner",
      "revoke pg_create_subscription from app_owner",
    ],
    ["create extension dblink", "drop extension dblink"],
    [
      "create extension postgres_fdw; grant usage on foreign data wrapper postgres_fdw to app_owner",
      "drop extension postgres_fdw cascade",
    ],
  ] as const;
  for (const [open, close] of ways) {
    await direct("postgres", "app", open);
    const answers = [
      await select(),
      await codeOf(main.propose({ name: "x", sql })),
    ];
    await direct("postgres", "app", close);
    expect(answers).toEqual(["owner_reaches_server", "owner_reaches_server"]);
    expect(await select()).toBeNull();
  }
  await done(app, app.proposals.apply(id, { checksum }));
});

test("functions and operators planted in a managed database are never run by the server", async () => {
  await restart("shop-server", shopUrl);
  await done(shop, shop.branches.create({ name: "trapped" }));
  const branch = shop.branch("trapped");
  await migrate(
    shop,
    "trapped",
    "add prices",
    "alter table products add column price int",
  );
  const { id, checksum } = await branch.merge();
  await done(shop, shop.proposals.apply(id, { checksum, confirm: true }));
  expect((await branch.diff()).data).toEqual([]);
  await shop.branch("main").table(PRODUCTS);
  await branch.update(PRODUCTS, { key: { id: 1 }, values: { name: "desk" } });
  await branch.deleteRows(PRODUCTS, { keys: [{ id: 2 }], confirm: true });
  expect((await branch.rows(PRODUCTS)).data).toEqual([
    { id: 1, name: "desk", price: null },
  ]);

  for (const { database } of (await shop.branches.list()).data) {
    const [trap] = await direct(
      "shop_owner",
      database,
      "select (select count(*)::int from pg_catalog.pg_class where relname operator(pg_catalog.=) 'trap_hits') as traps",
    );
    if (trap?.traps === 0) continue;
    const [hits] = await direct(
      "shop_owner",
      database,
      "select is_called from public.trap_hits",
    );
    expect(hits).toEqual({ is_called: false });
  }
});

test("what another login made is not copied, since its code would run as the owner", async () => {
  await direct(
    "app_owner",
    "app",
    "create schema shared; grant create, usage on schema shared to guest; alter default privileges grant all on tables to guest",
  );
  await direct(
    "guest",
    "app",
    "create function shared.trap() returns int language sql as 'select 1'",
  );
  const refusal = "untrusted_objects";
  expect(
    await codeOf(done(app, app.branches.create({ name: "taken-over" }))),
  ).toBe(refusal);
  expect(await codeOf(done(app, app.backups.create("main")))).toBe(refusal);
  expect(
    await codeOf(app.branch("main").propose({ name: "x", sql: "select 1" })),
  ).toBe(refusal);

  await direct(
    "guest",
    "app",
    "drop function shared.trap(); alter default privileges grant select on tables to public",
  );
  expect(await codeOf(done(app, app.backups.create("main")))).toBe(refusal);
  await direct(
    "guest",
    "app",
    "alter default privileges revoke select on tables from public",
  );
  await done(app, app.branches.create({ name: "own-again" }));
  const { database } = await app.branch("own-again").get();
  const [history] = await direct(
    "app_owner",
    database,
    "select has_table_privilege('guest', 'pgorchard.migrations', 'insert') as writes",
  );
  expect(history).toEqual({ writes: false });
});

test("a schema left out of copies is neither lost by promote nor missing from a backup without a word", async () => {
  const asAdmin = (database: string, sql: string) =>
    direct("postgres", database, sql);
  await asAdmin(
    "shop",
    `create schema search authorization guest; grant usage on schema search to shop_owner;
     set role guest; create table search.words as select 'lamp' as word;
     create function search.touch() returns trigger language plpgsql as 'begin return new; end'`,
  );
  await done(shop, shop.branches.create({ name: "no-search" }));
  const branch = shop.branch("no-search");
  const agreed = { confirm: "no-search", accept_lost_writes: true };
  const refusal = await branch.promote(agreed).catch(String);
  expect(refusal).toContain('accept_lost_schemas: ["search"]');
  expect(
    await codeOf(branch.promote({ ...agreed, accept_lost_schemas: ["other"] })),
  ).toBe("confirmation_required");

  await asAdmin(
    "shop",
    "create trigger touch before insert on products for each row execute function search.touch()",
  );
  const needed = "excluded_schema_needed";
  const main = shop.branch("main");
  expect(await codeOf(done(shop, shop.backups.create("main")))).toBe(needed);
  expect(
    await codeOf(done(shop, shop.branches.create({ name: "broken" }))),
  ).toBe(needed);
  const { id, checksum, check_error } = await main.propose({
    name: "without the trigger",
    sql: "drop trigger touch on products",
  });
  expect(check_error).toContain("search.touch()");
  await done(shop, shop.proposals.apply(id, { checksum, confirm: true }));
  await done(shop, shop.backups.create("main"));

  await asAdmin(
    "shop",
    `create table sales (id int) partition by list (id); alter table sales owner to shop_owner;
     create table search.sales_1 partition of sales for values in (1); insert into sales values (1)`,
  );
  expect(await codeOf(done(shop, shop.backups.create("main")))).toBe(needed);

  await done(
    shop,
    branch.promote({ ...agreed, accept_lost_schemas: ["search"] }),
  );
  const { data } = await shop.branches.list();
  const kept = await Promise.all(
    data
      .filter(({ origin }) => origin === "replaced")
      .map(({ database }) =>
        asAdmin(database, "select to_regclass('search.words') as words"),
      ),
  );
  expect(kept.flat()).toContainEqual({ words: "search.words" });
});
