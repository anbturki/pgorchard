import type { Access } from "../adapters/api-keys";
import { AppError } from "../errors";
import type { Logger } from "../logger";
import { errorResponse } from "./error-response";
import { createRouter } from "./router";
import { createRoutes, type RoutesDeps } from "./routes";

export interface HandlerDeps extends RoutesDeps {
  readonly logger: Logger;
  readonly accessOf: (key: string) => Access | null;
}

const HEALTH_PATH = "/healthz";
const READINESS_PATH = "/readyz";
const REQUEST_ID = "x-request-id";
const BEARER = /^Bearer +(\S{1,512})$/i;

async function readiness(isReady: () => Promise<boolean>): Promise<Response> {
  if (await isReady()) return Response.json({ status: "ok" });
  return Response.json({ status: "unavailable" }, { status: 503 });
}

export function createHandler(deps: HandlerDeps) {
  const { logger, store, accessOf } = deps;
  const find = createRouter(createRoutes(deps));

  /** The key is checked first: without one, no path tells whether it exists. */
  async function answer(request: Request, url: URL): Promise<Response> {
    const key = BEARER.exec(request.headers.get("authorization") ?? "")?.[1];
    const access = key === undefined ? null : accessOf(key);
    if (access === null) throw new AppError("invalid_api_key");
    const { endpoint, part } = find(request.method, url.pathname);
    if (endpoint.access === "admin" && access !== "admin") {
      throw new AppError("admin_key_required");
    }
    return endpoint.answer({ request, query: url.searchParams, access, part });
  }

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === HEALTH_PATH) return Response.json({ status: "ok" });
    if (url.pathname === READINESS_PATH) return readiness(store.isReady);
    const startedAt = performance.now();
    const requestId = crypto.randomUUID();
    const log = logger.child({ requestId });
    const response = await answer(request, url).catch((error) =>
      errorResponse(log, error),
    );
    response.headers.set(REQUEST_ID, requestId);
    const durationMs = Math.round(performance.now() - startedAt);
    const { method } = request;
    log.info({ method, status: response.status, durationMs }, "answered");
    return response;
  };
}
