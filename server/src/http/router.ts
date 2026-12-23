import type { Page } from "../../../client/src/types";
import type { Access } from "../adapters/api-keys";
import { AppError } from "../errors";
import { cursorOf } from "./request-reader";

export const METHODS = ["GET", "POST", "PATCH", "DELETE"] as const;
type Method = (typeof METHODS)[number];

export interface Call {
  readonly request: Request;
  readonly query: URLSearchParams;
  readonly access: Access;
  /** The path's variable part of this name, decoded. */
  part(name: string): string;
}

export interface Endpoint {
  readonly access: Access;
  readonly answer: (call: Call) => Promise<Response>;
}

/** Variable parts are written `:name`. */
export interface Route {
  readonly path: string;
  readonly methods: Partial<Record<Method, Endpoint>>;
}

export const readable = (answer: Endpoint["answer"]): Endpoint => ({
  access: "read",
  answer,
});
export const adminOnly = (answer: Endpoint["answer"]): Endpoint => ({
  access: "admin",
  answer,
});

const CREATED = 201;
const ACCEPTED = 202;
const NO_CONTENT = 204;

export const created = (body: unknown) =>
  Response.json(body, { status: CREATED });
export const accepted = (body: unknown) =>
  Response.json(body, { status: ACCEPTED });
export const noContent = () => new Response(null, { status: NO_CONTENT });

export const pageResponse = <T>({ data, next_cursor }: Page<T>) =>
  Response.json({ data, next_cursor: next_cursor && cursorOf(next_cursor) });

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new AppError("not_found");
  }
}

/** The path's variable parts, or `null` when it is another path. */
function match(
  pattern: readonly string[],
  path: readonly string[],
): ReadonlyMap<string, string> | null {
  if (pattern.length !== path.length) return null;
  const parts = new Map<string, string>();
  for (const [index, piece] of pattern.entries()) {
    const given = path[index] ?? "";
    if (piece.startsWith(":")) parts.set(piece.slice(1), given);
    else if (piece !== given) return null;
  }
  return parts;
}

export function createRouter(routes: readonly Route[]) {
  const table = routes.map(({ path, methods }) => ({
    pattern: path.split("/"),
    methods: new Map(Object.entries(methods)),
  }));

  return function find(method: string, path: string) {
    const pieces = path.split("/");
    for (const { pattern, methods } of table) {
      const parts = match(pattern, pieces);
      if (parts === null) continue;
      const endpoint = methods.get(method);
      if (endpoint === undefined) throw new AppError("method_not_allowed");
      return {
        endpoint,
        part: (name: string) => decoded(parts.get(name) ?? ""),
      };
    }
    throw new AppError("not_found");
  };
}
