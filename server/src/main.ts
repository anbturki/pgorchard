import { startServer } from "./composition";
import { loadConfig } from "./env";
import { errorResponse } from "./http/error-response";
import { createLogger, failureOf } from "./logger";

/** Bun answers a body over its own limit without our error body, so ours is a little lower. */
const BODY_LIMIT_MARGIN_BYTES = 1_024;
/** The longest Bun takes: a slow statement or a trial run must be able to answer. */
const IDLE_TIMEOUT_SECONDS = 255;

const config = loadConfig(process.env);
const logger = createLogger(config.LOG_LEVEL);
const app = await startServer(config, logger).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : undefined;
  logger.fatal({ ...failureOf(error), message }, "could not start");
  process.exit(1);
});

const server = Bun.serve({
  port: config.PORT,
  maxRequestBodySize: config.MAX_REQUEST_BYTES + BODY_LIMIT_MARGIN_BYTES,
  idleTimeout: IDLE_TIMEOUT_SECONDS,
  fetch: app.handle,
  error: (error) => errorResponse(logger, error),
});
logger.info({ port: server.port }, "listening");

async function shutDown(): Promise<void> {
  void server.stop();
  await app.close();
  process.exit(0);
}

process.on("SIGTERM", shutDown);
process.on("SIGINT", shutDown);
