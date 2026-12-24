import type {
  BranchInput,
  Operation,
  PromoteInput,
  SchemaDifference,
} from "../../../client/src/types";
import { readSchema } from "../adapters/catalogue";
import { schemaNames } from "../adapters/left-out-schemas";
import type { OwnerSession, OwnerSessions } from "../adapters/owner-sessions";
import type { ServerDatabases } from "../adapters/server-databases";
import { type Store, swapRows } from "../adapters/store";
import type { StoredBranch } from "../adapters/store-rows";
import { MAIN_BRANCH } from "../constants";
import { AppError, found } from "../errors";
import { requireConfirmation } from "./confirmation";
import type { ManagedDatabases } from "./managed-databases";
import type { Operations } from "./operations";
import { byName, differencesOf } from "./schema-diff";

export interface BranchesDeps {
  readonly store: Store;
  readonly server: ServerDatabases;
  readonly databases: ManagedDatabases;
  readonly sessions: OwnerSessions;
  readonly operations: Operations;
  readonly newId: () => string;
  readonly statementTimeoutMs: number;
  readonly excludedSchemas: readonly string[];
}

export async function readyBranch(
  store: Store,
  name: string,
): Promise<StoredBranch> {
  const branch = found(await store.branch(name), "branch_not_found");
  if (branch.state !== "ready") throw new AppError("branch_not_ready");
  return branch;
}

/** The branch again, once an operation holds it: it may have changed since the request was read. */
export async function heldBranch(
  store: Store,
  { id, name }: StoredBranch,
): Promise<StoredBranch> {
  const branch = await store.branchById(id);
  if (branch?.name !== name) throw new AppError("branch_not_found");
  return branch;
}

const ENDS_SESSIONS =
  "Every connection to both is closed, and a transaction still open in one is undone";
const LEAVES_WRITES = `The new \`${MAIN_BRANCH}\` will have the rows of this branch and no others. Whatever else \`${MAIN_BRANCH}\` holds, such as all that was written to it since the copy was made, stays behind in the branch \`${MAIN_BRANCH}-before-<date>\`.`;
const HAS_NO_ROWS = "This branch was made without the rows. ";
const IS_IMPORTED = `This branch was imported, so it has nothing of \`${MAIN_BRANCH}\`. `;

function contentsOf({ data, origin }: StoredBranch): string {
  if (!data) return HAS_NO_ROWS;
  return origin === "import" ? IS_IMPORTED : "";
}

const NO_SUBJECT = { backupId: null, proposalId: null } as const;

/** `main-before-20261224-101500-123`, in UTC. The thousandths keep two in one second apart. */
const asideName = (now: Date): string =>
  `${MAIN_BRANCH}-before-${now.toISOString().slice(0, 23).replace(/[-:]/g, "").replace(/[T.]/g, "-")}`;

export function createBranches(deps: BranchesDeps) {
  const { store, server, databases, sessions, operations, newId } = deps;

  const reading = <T>(
    database: string,
    read: (session: OwnerSession) => Promise<T>,
  ) =>
    sessions.transaction(
      database,
      {
        path: "system",
        isReadOnly: true,
        statementTimeoutMs: deps.statementTimeoutMs,
      },
      read,
    );

  /** What `main` has in a schema left out of copies is not in the branch, even when the branch has a schema of that name. */
  async function refuseLostSchemas(
    main: StoredBranch,
    branch: StoredBranch,
    accepted: readonly string[],
  ): Promise<void> {
    const [current, coming] = await Promise.all([
      reading(main.database, schemaNames),
      reading(branch.database, schemaNames),
    ]);
    const lost = current.filter(
      (name) => !coming.includes(name) || deps.excludedSchemas.includes(name),
    );
    if (lost.every((name) => accepted.includes(name))) return;
    throw new AppError("confirmation_required", {
      param: "accept_lost_schemas",
      detail: `The new \`${MAIN_BRANCH}\` will not have what \`${MAIN_BRANCH}\` has now in these schemas: ${lost.join(", ")}. Whatever uses them stops working. They stay behind in the branch \`${MAIN_BRANCH}-before-<date>\`. Send \`accept_lost_schemas: ${JSON.stringify(lost)}\` to go on without them.`,
    });
  }

  async function create(input: BranchInput): Promise<Operation> {
    const parent = await readyBranch(store, input.parent ?? MAIN_BRANCH);
    const id = newId();
    const database = databases.newName();
    const withRows = input.data ?? true;
    return operations.start(
      {
        ...NO_SUBJECT,
        kind: "create_branch",
        branch: input.name,
        reads: [parent.id],
        writes: [id],
        newBranch: {
          id,
          name: input.name,
          origin: "branch",
          database,
          parentId: parent.id,
          data: withRows && parent.data,
        },
      },
      async ({ signal }) => {
        const from = await heldBranch(store, parent);
        const version = await databases.copy(
          from.database,
          database,
          withRows,
          signal,
        );
        await store.setForkVersion(id, version);
      },
    );
  }

  async function remove(name: string, confirm: string | null) {
    const branch = found(await store.branch(name), "branch_not_found");
    if (branch.origin === "main") throw new AppError("branch_is_main");
    requireConfirmation(confirm, name, "deletes the branch and its database");
    return operations.start(
      {
        ...NO_SUBJECT,
        kind: "delete_branch",
        branch: name,
        reads: [],
        writes: [branch.id],
      },
      async ({ stillHeld }) => {
        if (await store.hasChildren(branch.id)) {
          throw new AppError("branch_has_children");
        }
        const now = await heldBranch(store, branch);
        await stillHeld();
        await server.drop(now.database);
        await store.deleteBranch(branch.id);
      },
    );
  }

  async function promote(name: string, input: PromoteInput) {
    const branch = await readyBranch(store, name);
    if (branch.origin === "main") throw new AppError("branch_is_main");
    requireConfirmation(
      input.confirm ?? null,
      name,
      `puts this branch, with the rows it has now, in the place of \`${MAIN_BRANCH}\`. ${ENDS_SESSIONS}`,
    );
    if (input.accept_lost_writes !== true) {
      throw new AppError("confirmation_required", {
        param: "accept_lost_writes",
        detail: `${contentsOf(branch)}${LEAVES_WRITES} Stop your app first, or send \`accept_lost_writes: true\` to go on without them.`,
      });
    }
    const main = await readyBranch(store, MAIN_BRANCH);
    const acceptedSchemas = input.accept_lost_schemas ?? [];
    await refuseLostSchemas(main, branch, acceptedSchemas);
    return operations.start(
      {
        ...NO_SUBJECT,
        kind: "promote_branch",
        branch: name,
        reads: [],
        writes: [main.id, branch.id],
      },
      async ({ stillHeld }) => {
        const now = await heldBranch(store, branch);
        const aside = databases.newName();
        await server.copyAccess(main.database, now.database);
        await refuseLostSchemas(main, now, acceptedSchemas);
        await stillHeld();
        await server.swap(
          { main: main.database, database: now.database, aside },
          (sql) =>
            swapRows(sql, {
              mainId: main.id,
              branchId: branch.id,
              asideName: asideName(new Date()),
              asideDatabase: aside,
            }),
        );
      },
    );
  }

  return {
    create,
    remove,
    promote,

    async get(name: string): Promise<StoredBranch> {
      return found(await store.branch(name), "branch_not_found");
    },

    /** What the branch's schema has that its parent's has not, and the other way round. */
    async diff(name: string): Promise<readonly SchemaDifference[]> {
      const branch = await readyBranch(store, name);
      const parent = await parentOf(store, branch);
      const [before, after] = await Promise.all([
        reading(parent.database, readSchema),
        reading(branch.database, readSchema),
      ]);
      return differencesOf(before, after, byName);
    },
  };
}

export async function parentOf(
  store: Store,
  { parentId }: StoredBranch,
): Promise<StoredBranch> {
  const parent = parentId === null ? null : await store.branchById(parentId);
  return found(parent, "branch_has_no_parent");
}

export type Branches = ReturnType<typeof createBranches>;
