import { describe, expect, it } from "vitest";

import { iterate, sequence } from "../../src/core/steps";
import type { StepOutcome } from "../../src/core/steps";

const DEEP_STEPS = 5000;

describe("core/steps", () => {
  it("runs a state machine until done", async () => {
    const seen: number[] = [];
    const { signal } = new AbortController();

    const result = await iterate<number, string>(
      0,
      (state, innerSignal) => {
        expect(innerSignal).toBe(signal);
        seen.push(state);
        if (state === 3) {
          return Promise.resolve({ done: true, value: "finished" });
        }
        return Promise.resolve({ done: false, next: state + 1 });
      },
      signal
    );

    expect(seen).toStrictEqual([0, 1, 2, 3]);
    expect(result).toBe("finished");
  });

  it("checks the signal before the first step", async () => {
    const controller = new AbortController();
    const reason = new Error("aborted");
    controller.abort(reason);
    let called = false;
    const step = (): Promise<StepOutcome<number, number>> => {
      called = true;
      return Promise.resolve({ done: true, value: 1 });
    };

    await expect(iterate(0, step, controller.signal)).rejects.toBe(reason);
    expect(called).toBeFalsy();
  });

  it("checks the signal before each subsequent step", async () => {
    const controller = new AbortController();
    const reason = new Error("aborted");
    let calls = 0;
    const result = iterate<number, string>(
      0,
      (state) => {
        calls += 1;
        controller.abort(reason);
        return Promise.resolve({ done: false, next: state + 1 });
      },
      controller.signal
    );

    await expect(result).rejects.toBe(reason);
    expect(calls).toBe(1);
  });

  it("turns a synchronous step throw into a rejection", async () => {
    const failure = new Error("sync failure");
    const step = (): Promise<StepOutcome<number, string>> => {
      throw failure;
    };

    await expect(iterate(0, step, new AbortController().signal)).rejects.toBe(
      failure
    );
  });

  it("keeps a flat stack for thousands of steps", async () => {
    const result = await iterate<number, number>(
      0,
      (state): Promise<StepOutcome<number, number>> =>
        state < DEEP_STEPS
          ? Promise.resolve({ done: false, next: state + 1 })
          : Promise.resolve({ done: true, value: state }),
      new AbortController().signal
    );

    expect(result).toBe(DEEP_STEPS);
  });

  it("runs sequence items in order with their index", async () => {
    const seen: string[] = [];
    const { signal } = new AbortController();

    const result = await sequence(
      ["a", "b", "c"],
      (item, index, innerSignal) => {
        expect(innerSignal).toBe(signal);
        seen.push(`${item}:${index}`);
        return Promise.resolve(item.toUpperCase());
      },
      signal
    );

    expect(seen).toStrictEqual(["a:0", "b:1", "c:2"]);
    expect(result).toStrictEqual(["A", "B", "C"]);
  });

  it("returns an empty array for no items", async () => {
    const result = await sequence(
      [],
      (item: string) => Promise.resolve(item),
      new AbortController().signal
    );

    expect(result).toStrictEqual([]);
  });

  it("stops before the next item when aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("aborted");
    const seen: number[] = [];
    const result = sequence(
      [10, 20, 30],
      (item, index) => {
        seen.push(index);
        if (index === 0) {
          controller.abort(reason);
        }
        return Promise.resolve(item);
      },
      controller.signal
    );

    await expect(result).rejects.toBe(reason);
    expect(seen).toStrictEqual([0]);
  });

  it("stops chain execution at the first rejection", async () => {
    const failure = new Error("item failed");
    const seen: number[] = [];
    const result = sequence(
      [1, 2, 3],
      (item) => {
        seen.push(item);
        if (item === 2) {
          return Promise.reject(failure);
        }
        return Promise.resolve(item);
      },
      new AbortController().signal
    );

    await expect(result).rejects.toBe(failure);
    expect(seen).toStrictEqual([1, 2]);
  });

  it("keeps a flat stack for thousands of sequence items", async () => {
    const items = Array.from({ length: DEEP_STEPS }, (_, index) => index);

    const result = await sequence(
      items,
      (item) => Promise.resolve(item * 2),
      new AbortController().signal
    );

    expect(result).toHaveLength(DEEP_STEPS);
    expect(result.at(-1)).toBe((DEEP_STEPS - 1) * 2);
  });
});
