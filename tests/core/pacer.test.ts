import { describe, expect, it } from "vitest";

import {
  createPacer,
  DEFAULT_GAP_MS,
  DEFAULT_RETRY_MS,
} from "../../src/core/pacer";

interface TestClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly advance: (ms: number) => void;
  readonly sleeps: number[];
}

const createClock = (): TestClock => {
  let time = 0;
  const sleeps: number[] = [];

  return {
    advance: (ms: number) => {
      time += ms;
    },
    now: () => time,
    sleep: (ms: number) => {
      sleeps.push(ms);
      time += ms;
      return Promise.resolve();
    },
    sleeps,
  };
};

const createSignal = (): AbortSignal => new AbortController().signal;

const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    return error;
  }
};

describe("core/pacer", () => {
  it("[D4] waits for the gap from the previous completion", async () => {
    const clock = createClock();
    const pacer = createPacer({
      gapMs: 500,
      isQuotaError: () => false,
      now: clock.now,
      sleep: clock.sleep,
    });
    const starts: number[] = [];

    const first = pacer.run(() => {
      starts.push(clock.now());
      clock.advance(100);
      return Promise.resolve("a");
    }, createSignal());
    const second = pacer.run(() => {
      starts.push(clock.now());
      return Promise.resolve("b");
    }, createSignal());

    const values = await Promise.all([first, second]);

    expect(values).toStrictEqual(["a", "b"]);
    expect(starts).toStrictEqual([0, 600]);
    expect(clock.sleeps).toStrictEqual([500]);
  });

  it("runs queued jobs one at a time in FIFO order", async () => {
    const clock = createClock();
    const pacer = createPacer({
      gapMs: 0,
      isQuotaError: () => false,
      now: clock.now,
      sleep: clock.sleep,
    });
    const order: number[] = [];
    let active = 0;
    let maxActive = 0;

    const job = async (id: number): Promise<number> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(id);
      await Promise.resolve();
      active -= 1;
      return id;
    };

    const values = await Promise.all([
      pacer.run(() => job(1), createSignal()),
      pacer.run(() => job(2), createSignal()),
      pacer.run(() => job(3), createSignal()),
    ]);

    expect(values).toStrictEqual([1, 2, 3]);
    expect(order).toStrictEqual([1, 2, 3]);
    expect(maxActive).toBe(1);
  });

  it("retries one quota failure after the retry delay", async () => {
    const clock = createClock();
    const pacer = createPacer({
      gapMs: 0,
      isQuotaError: (error) =>
        error instanceof Error && error.message === "quota",
      now: clock.now,
      retryMs: 550,
      sleep: clock.sleep,
    });
    const calls: number[] = [];

    const result = await pacer.run(() => {
      calls.push(clock.now());
      if (calls.length === 1) {
        return Promise.reject(new Error("quota"));
      }
      return Promise.resolve("ok");
    }, createSignal());

    expect(result).toBe("ok");
    expect(calls).toStrictEqual([0, 550]);
    expect(clock.sleeps).toStrictEqual([550]);
  });

  it("does not retry a quota failure twice", async () => {
    const clock = createClock();
    const pacer = createPacer({
      gapMs: 0,
      isQuotaError: (error) =>
        error instanceof Error && error.message === "quota",
      now: clock.now,
      retryMs: 550,
      sleep: clock.sleep,
    });
    let calls = 0;

    const result = pacer.run(() => {
      calls += 1;
      return Promise.reject(new Error("quota"));
    }, createSignal());

    await expect(result).rejects.toThrow("quota");
    expect(calls).toBe(2);
  });

  it("releases the queue after a non-quota failure", async () => {
    const clock = createClock();
    const pacer = createPacer({
      gapMs: 0,
      isQuotaError: (error) =>
        error instanceof Error && error.message === "quota",
      now: clock.now,
      sleep: clock.sleep,
    });
    const failure = new Error("capture failed");

    const first = pacer.run(() => Promise.reject(failure), createSignal());
    const second = pacer.run(() => Promise.resolve("next"), createSignal());

    await expect(first).rejects.toBe(failure);
    await expect(second).resolves.toBe("next");
  });

  it("rejects an already aborted job without calling it", async () => {
    const clock = createClock();
    const pacer = createPacer({
      gapMs: 0,
      isQuotaError: () => false,
      now: clock.now,
      sleep: clock.sleep,
    });
    const controller = new AbortController();
    const reason = new Error("cancel");
    controller.abort(reason);
    let called = false;
    const fn = () => {
      called = true;
      return Promise.resolve("no");
    };

    await expect(pacer.run(fn, controller.signal)).rejects.toBe(reason);
    expect(called).toBeFalsy();
  });

  it("rejects a queued job immediately when it aborts", async () => {
    const clock = createClock();
    const pacer = createPacer({
      gapMs: 0,
      isQuotaError: () => false,
      now: clock.now,
      sleep: clock.sleep,
    });
    const gate = Promise.withResolvers<undefined>();
    const started: string[] = [];
    const first = pacer.run(() => {
      started.push("first");
      return gate.promise.then(() => 1);
    }, createSignal());
    const controller = new AbortController();
    const reason = new Error("cancel");
    const second = pacer.run(() => {
      started.push("second");
      return Promise.resolve(2);
    }, controller.signal);

    const rejection = rejectionOf(second);
    controller.abort(reason);
    const caught = await rejection;
    expect(caught).toBe(reason);

    gate.resolve(undefined);
    await expect(first).resolves.toBe(1);
    expect(started).toStrictEqual(["first"]);
  });

  it("never wedges after a running job aborts", async () => {
    const clock = createClock();
    const pacer = createPacer({
      gapMs: 0,
      isQuotaError: () => false,
      now: clock.now,
      sleep: clock.sleep,
    });
    const gate = Promise.withResolvers<string>();
    const started = Promise.withResolvers<undefined>();
    const controller = new AbortController();
    const reason = new Error("cancel");

    const running = pacer.run(() => {
      started.resolve(undefined);
      return gate.promise;
    }, controller.signal);
    await started.promise;

    const rejection = rejectionOf(running);
    controller.abort(reason);
    const caught = await rejection;
    expect(caught).toBe(reason);

    const next = pacer.run(() => Promise.resolve("next"), createSignal());
    gate.resolve("late");

    await expect(next).resolves.toBe("next");
  });

  it("exposes the documented default timings", () => {
    expect(DEFAULT_GAP_MS).toBe(500);
    expect(DEFAULT_RETRY_MS).toBe(550);
  });
});
