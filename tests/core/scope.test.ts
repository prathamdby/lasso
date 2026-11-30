import { afterEach, describe, expect, it, vi } from "vitest";

import { Scope, withScope } from "../../src/core/scope";

const asAggregateError = (error: unknown): AggregateError => {
  if (!(error instanceof AggregateError)) {
    throw new TypeError("expected an AggregateError");
  }
  return error;
};

const asError = (error: unknown): Error => {
  if (!(error instanceof Error)) {
    throw new TypeError("expected an Error");
  }
  return error;
};

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe("core/scope", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("[S1] disposes in LIFO order exactly once", async () => {
    const scope = new Scope();
    const order: string[] = [];

    scope.defer(() => {
      order.push("first");
    });
    scope.defer(() => {
      order.push("second");
    });

    await scope.close();
    await scope.close();

    expect(order).toStrictEqual(["second", "first"]);
  });

  it("[S1] adopts a value and disposes it once", async () => {
    const scope = new Scope();
    const disposed: unknown[] = [];
    const value = { id: 1 };

    const adopted = scope.adopt(value, (item) => {
      disposed.push(item);
    });
    await scope.close();

    expect(adopted).toBe(value);
    expect(disposed).toStrictEqual([value]);
  });

  it("[S2] shares one close promise between concurrent callers", async () => {
    const scope = new Scope();
    const first = scope.close();
    const second = scope.close();

    expect(second).toBe(first);
    await expect(first).resolves.toBeUndefined();
    expect(scope.close()).toBe(first);
  });

  it("[S2] aggregates disposer errors and never rejects", async () => {
    const errors: unknown[] = [];
    const scope = new Scope({
      onError: (error) => {
        errors.push(error);
      },
    });

    scope.defer(() => {
      throw new Error("first");
    });
    scope.defer(() => Promise.reject(new Error("second")));

    await expect(scope.close()).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(asAggregateError(errors.at(0)).errors).toHaveLength(2);
  });

  it("[S2] logs one aggregate when no error handler is set", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const scope = new Scope();

    scope.defer(() => {
      throw new Error("boom");
    });
    await scope.close();

    expect(spy).toHaveBeenCalledOnce();
    expect(asAggregateError(spy.mock.calls.at(0)?.at(0)).errors).toHaveLength(
      1
    );
  });

  it("[S3] disposes and rejects a late defer", async () => {
    const scope = new Scope();
    const disposed: string[] = [];
    const closed = scope.close();

    expect(() =>
      scope.defer(() => {
        disposed.push("late");
      })
    ).toThrow(/closed/u);
    await expect(closed).resolves.toBeUndefined();

    expect(disposed).toStrictEqual(["late"]);
  });

  it("[S3] disposes and rejects a late adopt", async () => {
    const scope = new Scope();
    const disposed: unknown[] = [];
    const value = { id: 1 };
    const closed = scope.close();

    expect(() =>
      scope.adopt(value, (item) => {
        disposed.push(item);
      })
    ).toThrow(/closed/u);
    await expect(closed).resolves.toBeUndefined();

    expect(disposed).toStrictEqual([value]);
  });

  it("[S3] reports a late disposer error", async () => {
    const errors: unknown[] = [];
    const scope = new Scope({
      onError: (error) => {
        errors.push(error);
      },
    });
    await scope.close();

    expect(() =>
      scope.defer(() => {
        throw new Error("late failure");
      })
    ).toThrow(/closed/u);
    await flushMicrotasks();

    expect(errors).toHaveLength(1);
  });

  it("[S4] closes children before parent disposers and aborts them", async () => {
    const parent = new Scope();
    const child = parent.child();
    const order: string[] = [];

    child.defer(() => {
      order.push("child");
    });
    parent.defer(() => {
      order.push(child.signal.aborted ? "parent:aborted" : "parent:live");
    });

    await parent.close();

    expect(order).toStrictEqual(["child", "parent:aborted"]);
    expect(child.signal.aborted).toBeTruthy();
  });

  it("[S4] closes a child without aborting its parent", async () => {
    const parent = new Scope();
    const child = parent.child();

    await child.close();

    expect(child.signal.aborted).toBeTruthy();
    expect(parent.signal.aborted).toBeFalsy();
    await parent.close();
  });

  it("[S5] times out a disposer and still runs the rest", async () => {
    vi.useFakeTimers();
    const scope = new Scope({ onError: () => {} });
    const order: string[] = [];
    const pending = Promise.withResolvers<undefined>();

    scope.defer(() => {
      order.push("after");
    });
    scope.defer(() => pending.promise, {
      label: "restore",
      timeoutMs: 50,
    });

    const closed = scope.close();
    await vi.advanceTimersByTimeAsync(60);
    await closed;

    expect(order).toStrictEqual(["after"]);
  });

  it("[S5] applies the two second cross-context default", async () => {
    vi.useFakeTimers();
    const errors: unknown[] = [];
    const scope = new Scope({
      onError: (error) => {
        errors.push(error);
      },
    });
    const pending = Promise.withResolvers<undefined>();

    scope.defer(() => pending.promise, {
      crossContext: true,
      label: "page restore",
    });

    const closed = scope.close();
    await vi.advanceTimersByTimeAsync(1999);
    expect(errors).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await closed;
    expect(errors).toHaveLength(1);
    expect(
      asError(asAggregateError(errors.at(0)).errors.at(0)).message
    ).toContain("timed out after 2000ms");
  });

  it("[S6] closing one child leaves siblings and the parent intact", async () => {
    const root = new Scope();
    const first = root.child();
    const second = root.child();
    const order: string[] = [];

    first.defer(() => {
      order.push("first");
    });
    second.defer(() => {
      order.push("second");
    });
    root.defer(() => {
      order.push("root");
    });

    await first.close();
    expect(order).toStrictEqual(["first"]);

    await root.close();
    expect(order).toStrictEqual(["first", "second", "root"]);
    expect(root.signal.aborted).toBeTruthy();
  });

  it("[S6] creates an already aborted child from a closed parent", async () => {
    const parent = new Scope();
    await parent.close();

    const child = parent.child();

    expect(child.signal.aborted).toBeTruthy();
    expect(() => child.defer(() => {})).toThrow(/closed/u);
  });

  it("[S7] implements Symbol.asyncDispose", async () => {
    const symbol: unknown = Reflect.get(Symbol, "asyncDispose");
    expect(symbol).toBeTypeOf("symbol");
    if (typeof symbol !== "symbol") {
      throw new TypeError("Symbol.asyncDispose is unavailable");
    }

    const scope = new Scope();
    let disposed = false;
    scope.defer(() => {
      disposed = true;
    });

    const dispose: unknown = Reflect.get(scope, symbol);
    expect(dispose).toBeTypeOf("function");
    if (typeof dispose !== "function") {
      throw new TypeError("Scope has no async disposer");
    }

    await Reflect.apply(dispose, scope, []);
    expect(disposed).toBeTruthy();
  });

  it("[I13] restores resources on the success and throw paths", async () => {
    const order: string[] = [];
    const value = await withScope((scope) => {
      scope.defer(() => {
        order.push("success");
      });
      return "ok";
    });

    const failure = new Error("capture failed");
    await expect(
      withScope((scope) => {
        scope.defer(() => {
          order.push("throw");
        });
        throw failure;
      })
    ).rejects.toBe(failure);

    expect(value).toBe("ok");
    expect(order).toStrictEqual(["success", "throw"]);
  });
});
