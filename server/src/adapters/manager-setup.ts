import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { OWN_SCHEMA } from "../product";
import type { ManagerDatabase, Query } from "./manager-database";
import { claimOwnSchema, refuseOutsiders } from "./own-schema";

const LEDGER = `"${OWN_SCHEMA}"."setup_steps"`;
const SQL_FILE = /^\d{4}_[a-z0-9_-]+\.sql$/;

async function applyMissing(sql: Query, folder: string): Promise<void> {
  const rows = await sql.query(`select "name" from ${LEDGER}`);
  const applied = new Set(rows.map((row) => row.name));
  const names = (await readdir(folder)).filter((name) => SQL_FILE.test(name));
  for (const name of names.sort()) {
    if (applied.has(name)) continue;
    await sql.query(await readFile(join(folder, name), "utf8"));
    await sql.query(`insert into ${LEDGER} ("name") values ($1)`, [name]);
  }
}

/** Makes or updates the server's own tables, all in one transaction. Safe to repeat. */
export function setUpManagerDatabase(
  database: ManagerDatabase,
  folder: string,
): Promise<void> {
  return database.transaction(async (sql) => {
    await claimOwnSchema(sql);
    await sql.query(
      `create table if not exists ${LEDGER} (
         "name" text primary key,
         "applied_at" timestamptz not null default now()
       )`,
    );
    await applyMissing(sql, folder);
    await refuseOutsiders(sql);
  });
}
