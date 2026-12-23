import type { Operation } from "../../../client/src/types";
import {
  HEARTBEAT_MS,
  type OperationLog,
  type OperationSubject,
} from "../adapters/operation-log";
import { AppError } from "../errors";

/** What an operation's work can ask while it runs. */
export interface Work {
  readonly signal: AbortSignal;
  /** Rejects when another server has taken this operation for lost: call it right before something that cannot be undone. */
  stillHeld(): Promise<void>;
}

export interface OperationsDeps {
  readonly log: OperationLog;
  readonly newId: () => string;
  readonly timeoutMs: number;
  /** For an error that is no refusal. */
  readonly onError: (error: unknown, operationId: string) => void;
}

const RETRY_FINISH_MS = 2_000;
const FINISH_ATTEMPTS = 20;

function refusalOf(error: unknown, signal: AbortSignal): AppError {
  if (error instanceof AppError) return error;
  const isTimeout = signal.aborted && signal.reason?.name === "TimeoutError";
  if (isTimeout) {
    return new AppError("copy_failed", {
      detail: "It took longer than this server allows.",
    });
  }
  return new AppError("internal", { cause: error });
}

/** Long work that answers at once and is followed by its id. */
export function createOperations(deps: OperationsDeps) {
  const { log, newId, timeoutMs, onError } = deps;
  const running = new Set<Promise<void>>();
  const stop = new AbortController();
  let isClosing = false;

  async function finish(id: string, error: AppError | null): Promise<void> {
    const shown =
      error === null ? null : { code: error.code, detail: error.message };
    for (let attempt = 1; attempt <= FINISH_ATTEMPTS; attempt += 1) {
      try {
        return await log.finish(id, shown);
      } catch (failure) {
        onError(failure, id);
        await Bun.sleep(RETRY_FINISH_MS);
      }
    }
  }

  async function carryOut(id: string, work: (w: Work) => Promise<void>) {
    const lost = new AbortController();
    const signal = AbortSignal.any([
      stop.signal,
      lost.signal,
      AbortSignal.timeout(timeoutMs),
    ]);
    const stillHeld = async () => {
      signal.throwIfAborted();
      if (await log.beat(id)) return;
      lost.abort(new AppError("interrupted"));
      signal.throwIfAborted();
    };
    const beating = setInterval(
      () => void stillHeld().catch(() => {}),
      HEARTBEAT_MS,
    );
    try {
      await work({ signal, stillHeld });
      await finish(id, null);
    } catch (error) {
      const refusal = refusalOf(error, signal);
      if (refusal.code === "internal") onError(error, id);
      await finish(id, refusal);
    } finally {
      clearInterval(beating);
    }
  }

  return {
    async start(
      subject: OperationSubject,
      work: (work: Work) => Promise<void>,
    ): Promise<Operation> {
      if (isClosing) throw new AppError("unavailable");
      const id = newId();
      const operation = await log.start(id, subject);
      const done = carryOut(id, work).finally(() => running.delete(done));
      running.add(done);
      return operation;
    },

    /** Waits for what is running, then ends it as `interrupted`. */
    async close(graceMs: number): Promise<void> {
      isClosing = true;
      await Promise.race([Promise.allSettled(running), Bun.sleep(graceMs)]);
      stop.abort(new AppError("interrupted"));
      await Promise.allSettled(running);
    },
  };
}

export type Operations = ReturnType<typeof createOperations>;
