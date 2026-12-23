import type { ErrorCode } from "./error-codes.js";
import type { Problem } from "./types.js";

export interface ClientSettings {
  /** The server's address, such as `http://127.0.0.1:3920`. */
  readonly url: string;
  readonly key: string;
  readonly fetch?: typeof fetch;
}

/** A refusal from the server, or an operation that failed. */
export class DatabaseError extends Error {
  override readonly name = "DatabaseError";
  readonly code: ErrorCode | "unknown";
  /** `null` for an operation that was accepted and failed later. */
  readonly status: number | null;
  /** The field the refusal is about. */
  readonly param: string | null;
  readonly requestId: string | null;

  constructor(problem: Partial<Problem>, requestId: string | null = null) {
    super(
      problem.detail ?? `The server answered with status ${problem.status}.`,
    );
    this.code = problem.code ?? "unknown";
    this.status = problem.status ?? null;
    this.param = problem.param ?? null;
    this.requestId = requestId;
  }
}

export interface Call {
  readonly method?: string;
  readonly path: string;
  readonly query?: Readonly<
    Record<string, string | number | boolean | undefined>
  >;
  readonly body?: unknown;
}

export function createSend(settings: ClientSettings) {
  const base = settings.url.replace(/\/+$/, "");
  const send = settings.fetch ?? fetch;

  async function answer({ method = "GET", path, query, body }: Call) {
    const url = new URL(`${base}${path}`);
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const response = await send(url, {
      method,
      headers: {
        authorization: `Bearer ${settings.key}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.ok) return response;
    const problem = (await response.json().catch(() => ({}))) as Problem;
    throw new DatabaseError(
      { ...problem, status: response.status },
      response.headers.get("x-request-id"),
    );
  }

  return {
    answer,
    json: async <T>(call: Call): Promise<T> =>
      (await (await answer(call)).json()) as T,
    async nothing(call: Call): Promise<void> {
      await answer(call);
    },
  };
}

export type Send = ReturnType<typeof createSend>;

/** A URL drops these, escaped or not, and would then name another path. */
const NOT_A_NAME: readonly string[] = ["", ".", ".."];

export function pathOf(...parts: readonly string[]): string {
  if (parts.some((part) => NOT_A_NAME.includes(part))) {
    throw new TypeError('A name in a call cannot be empty, "." or "..".');
  }
  return `/v1/${parts.map(encodeURIComponent).join("/")}`;
}
