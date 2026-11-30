/**
 * One global FIFO pacer for quota-limited browser calls.
 *
 * The next call starts at least `gapMs` after the previous call settled, not
 * after it started, so a slow capture cannot push two calls into one quota
 * window. A quota rejection is retried once after `retryMs`. Queued jobs whose
 * signal aborts are rejected immediately and never reach the browser.
 */

export const DEFAULT_GAP_MS = 500;
export const DEFAULT_RETRY_MS = 550;

export interface PacerOptions {
  readonly gapMs?: number;
  readonly retryMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly isQuotaError?: (error: unknown) => boolean;
}

export interface Pacer {
  readonly run: <T>(
    fn: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal
  ) => Promise<T>;
}

interface PacerJob {
  readonly signal: AbortSignal;
  readonly run: (signal: AbortSignal) => Promise<void>;
  readonly fail: (error: unknown) => void;
  settled: boolean;
  detach: (() => void) | undefined;
}

const settle = (job: PacerJob, failed: boolean, error?: unknown): void => {
  if (job.settled) {
    return;
  }
  job.settled = true;
  job.detach?.();
  job.detach = undefined;
  if (failed) {
    job.fail(error);
  }
};

const defaultSleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setTimeout(resolve, ms);
  return promise;
};

const defaultIsQuotaError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|quota/iu.test(message);
};

const assertDelay = (value: number, name: string): void => {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number`);
  }
};

const createJob = <T>(
  fn: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  deferred: PromiseWithResolvers<T>
): PacerJob => {
  const job: PacerJob = {
    detach: undefined,
    fail: deferred.reject,
    run: async (innerSignal) => {
      deferred.resolve(await fn(innerSignal));
    },
    settled: false,
    signal,
  };
  const onAbort = (): void => {
    settle(job, true, signal.reason);
  };
  signal.addEventListener("abort", onAbort);
  job.detach = () => {
    signal.removeEventListener("abort", onAbort);
  };
  return job;
};

export const createPacer = (options: PacerOptions = {}): Pacer => {
  const gapMs = options.gapMs ?? DEFAULT_GAP_MS;
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const isQuotaError = options.isQuotaError ?? defaultIsQuotaError;

  assertDelay(gapMs, "gapMs");
  assertDelay(retryMs, "retryMs");

  let tail: Promise<void> = Promise.resolve();
  let lastCompletedAt: number | undefined;

  const runWithRetry = async (job: PacerJob): Promise<void> => {
    const attempt = async (retried: boolean): Promise<void> => {
      if (job.settled) {
        return;
      }
      try {
        await job.run(job.signal);
      } catch (error) {
        if (!retried && !job.signal.aborted && isQuotaError(error)) {
          await sleep(retryMs);
          await attempt(true);
          return;
        }
        throw error;
      }
    };
    await attempt(false);
  };

  const processJob = async (job: PacerJob): Promise<void> => {
    let started = false;
    try {
      const previous = lastCompletedAt;
      if (previous !== undefined) {
        const waitMs = previous + gapMs - now();
        if (waitMs > 0) {
          await sleep(waitMs);
        }
      }
      if (job.settled) {
        return;
      }
      started = true;
      await runWithRetry(job);
      settle(job, false);
    } catch (error) {
      settle(job, true, error);
    } finally {
      if (started) {
        lastCompletedAt = now();
      }
      job.detach?.();
      job.detach = undefined;
    }
  };

  const run = async <T>(
    fn: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal
  ): Promise<T> => {
    signal.throwIfAborted();
    const deferred = Promise.withResolvers<T>();
    const job = createJob(fn, signal, deferred);
    const previous = tail;
    tail = (async (): Promise<void> => {
      await previous;
      try {
        await processJob(job);
      } catch (error) {
        console.error("Pacer queue failed", error);
      }
    })();
    return await deferred.promise;
  };

  return { run };
};
