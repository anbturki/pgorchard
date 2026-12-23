import { escapeIdentifier } from "pg";
import { AppError } from "../errors";
import { OWN_SCHEMA } from "../product";
import type { OwnerSession } from "./owner-sessions";

/*
 * What an import or a backup holds may run code while it is loaded: a check
 * constraint, an index or a default can call a function of its own. So a login
 * that owns nothing and belongs to nothing loads it, and the owner takes the
 * result over. The owner is a member of the loader, never the other way round.
 */

/** Lets the loader fill a new, empty database. */
export async function openToLoader(
  session: OwnerSession,
  database: string,
  loader: string,
): Promise<void> {
  const role = escapeIdentifier(loader);
  const settings = await session.rows(
    "select 1 from pg_db_role_setting s join pg_roles r on r.oid = s.setrole where r.rolname = $1",
    [loader],
  );
  if (settings.length > 0) {
    throw new AppError("untrusted_objects", {
      detail: `The login \`${loader}\` has settings of its own, which code in an earlier import may have left. Remove them with \`alter role ... reset all\`, and give the login a new password.`,
    });
  }
  await session.rows(
    `grant connect, create on database ${escapeIdentifier(database)} to ${role}`,
  );
  await session.rows(`alter schema public owner to ${role}`);
}

/** Makes everything in the database the owner's, and takes back all the loader could do there. */
export async function takeOver(
  session: OwnerSession,
  loader: string,
): Promise<void> {
  const role = escapeIdentifier(loader);
  await session.rows(`reassign owned by ${role} to current_user`);
  await session.rows(`drop owned by ${role}`);
  await session.rows("alter schema public owner to pg_database_owner");
}

/** The history of migrations is this server's own: another's could hold code that would run at the next migration. */
export async function refuseForeignHistory(
  session: OwnerSession,
): Promise<void> {
  const found = await session.rows(
    "select 1 from pg_namespace where nspname = $1",
    [OWN_SCHEMA],
  );
  if (found.length === 0) return;
  throw new AppError("untrusted_objects", {
    detail: `The source sent a schema \`${OWN_SCHEMA}\`, which an import may not hold.`,
  });
}
