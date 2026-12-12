/**
 * Deterministic resource lifetime.
 *
 * A `Scope` owns disposers and child scopes. Closing is LIFO, idempotent, and
 * shared: concurrent callers await one promise that never rejects. A child
 * always closes before its parent's disposers run, and acquiring a resource
 * after cancellation disposes it immediately instead of leaking it.
 */

const CROSS_CONTEXT_TIMEOUT_MS = 2000;

export interface DisposeOptions {
  readonly timeoutMs?: number;
  readonly label?: string;
  readonly crossContext?: boolean;
}

export interface ScopeOptions {
  readonly label?: string;
  readonly onError?: (error: unknown) => void;
}

type Disposer = () => void | Promise<void>;

interface RegisteredDisposer {
  readonly run: Disposer;
  readonly timeoutMs: number | undefined;
  readonly label: string;
}

const abortError = (message: string): Error => {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
};

const normalizeAbortReason = (reason: unknown): Error => {
  if (reason instanceof Error) {
    return reason;
  }
  return abortError("scope aborted");
};

const logError = (error: unknown): void => {
  try {
    console.error(error);
  } catch (loggingError) {
    void loggingError;
  }
};

const report = (
  handler: ((error: unknown) => void) | undefined,
  error: unknown
): void => {
  if (handler === undefined) {
    logError(error);
    return;
  }
  try {
    handler(error);
  } catch (handlerError) {
    logError(new AggregateError([handlerError], "scope handler"));
  }
};

const createDisposer = (
  run: Disposer,
  options: DisposeOptions
): RegisteredDisposer => {
  const timeoutMs =
    options.timeoutMs ??
    (options.crossContext === true ? CROSS_CONTEXT_TIMEOUT_MS : undefined);
  if (
    timeoutMs !== undefined &&
    (!Number.isFinite(timeoutMs) || timeoutMs < 0)
  ) {
    throw new RangeError("timeoutMs must be a finite non-negative number");
  }
  return {
    label: options.label ?? "disposer",
    run,
    timeoutMs,
  };
};

const runDisposer = async (disposer: RegisteredDisposer): Promise<void> => {
  const { timeoutMs } = disposer;
  if (timeoutMs === undefined) {
    await disposer.run();
    return;
  }

  const timedOut = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    const error = new Error(`${disposer.label} timed out after ${timeoutMs}ms`);
    error.name = "DisposerTimeoutError";
    timedOut.reject(error);
  }, timeoutMs);

  try {
    await Promise.race([disposer.run(), timedOut.promise]);
  } finally {
    clearTimeout(timer);
  }
};

export class Scope {
  readonly #controller = new AbortController();
  readonly #disposers: RegisteredDisposer[] = [];
  readonly #children: Scope[] = [];
  readonly #onError: ((error: unknown) => void) | undefined;
  #closePromise: Promise<void> | undefined;

  constructor(options: ScopeOptions = {}) {
    this.#onError = options.onError;
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  defer(fn: Disposer, options: DisposeOptions = {}): void {
    this.#register(createDisposer(fn, options));
  }

  adopt<T>(
    value: T,
    dispose: (value: T) => void | Promise<void>,
    options: DisposeOptions = {}
  ): T {
    this.#register(createDisposer(() => dispose(value), options));
    return value;
  }

  child(): Scope {
    const child = new Scope(
      this.#onError === undefined ? {} : { onError: this.#onError }
    );

    if (this.#unavailable()) {
      child.#controller.abort(normalizeAbortReason(this.signal.reason));
      return child;
    }
    this.#children.push(child);
    return child;
  }

  close(): Promise<void> {
    const existing = this.#closePromise;
    if (existing !== undefined) {
      return existing;
    }
    // Abort listeners run synchronously and may call close again.
    const { promise, resolve } = Promise.withResolvers<undefined>();
    this.#closePromise = promise;
    this.#controller.abort(abortError("scope closed"));
    resolve(this.#performClose());
    return promise;
  }

  #register(disposer: RegisteredDisposer): void {
    if (this.#unavailable()) {
      const dispose = async (): Promise<void> => {
        try {
          await runDisposer(disposer);
        } catch (error) {
          report(this.#onError, error);
        }
      };
      void dispose();
      throw normalizeAbortReason(this.signal.reason);
    }
    this.#disposers.push(disposer);
  }

  #unavailable(): boolean {
    return this.signal.aborted;
  }

  async #performClose(): Promise<undefined> {
    const errors: unknown[] = [];
    await this.#closeChildren(errors);
    await this.#closeDisposers(errors);
    if (errors.length > 0) {
      report(this.#onError, new AggregateError(errors, "scope errors"));
    }
  }

  async #closeChildren(errors: unknown[]): Promise<void> {
    const closeAt = async (index: number): Promise<void> => {
      if (index < 0) {
        return;
      }
      const child = this.#children[index];
      if (child !== undefined) {
        try {
          await child.close();
        } catch (error) {
          errors.push(error);
        }
      }
      await closeAt(index - 1);
    };
    await closeAt(this.#children.length - 1);
  }

  async #closeDisposers(errors: unknown[]): Promise<void> {
    const closeNext = async (): Promise<void> => {
      const disposer = this.#disposers.pop();
      if (disposer === undefined) {
        return;
      }
      try {
        await runDisposer(disposer);
      } catch (error) {
        errors.push(error);
      }
      await closeNext();
    };
    await closeNext();
  }
}

const asyncDisposeSymbol: unknown = Reflect.get(Symbol, "asyncDispose");
if (typeof asyncDisposeSymbol === "symbol") {
  Object.defineProperty(Scope.prototype, asyncDisposeSymbol, {
    configurable: true,
    value(this: Scope): Promise<void> {
      return this.close();
    },
    writable: true,
  });
}

export const withScope = async <T>(
  fn: (scope: Scope) => Promise<T> | T
): Promise<T> => {
  const scope = new Scope();
  try {
    return await fn(scope);
  } finally {
    await scope.close();
  }
};
