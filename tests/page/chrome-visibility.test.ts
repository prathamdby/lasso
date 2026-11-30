// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";

import { Scope } from "../../src/core/scope";
import type {
  ChromeVisibilityHost,
  HideForGrabResult,
} from "../../src/page/chrome-visibility";
import { createChromeVisibility } from "../../src/page/chrome-visibility";

interface TestHost extends ChromeVisibilityHost {
  band: number;
  hidden: boolean;
  readonly hideStates: readonly boolean[];
  readonly measureCalls: readonly number[];
}

interface FrameQueue {
  readonly pending: FrameRequestCallback[];
  readonly raf: (callback: FrameRequestCallback) => number;
  readonly runNext: () => void;
}

const createTestHost = (): TestHost => {
  const hideStates: boolean[] = [];
  const measureCalls: number[] = [];
  let band = 0;
  let hidden = false;

  return {
    get band() {
      return band;
    },
    set band(value) {
      band = value;
    },
    get hidden() {
      return hidden;
    },
    hideStates,
    measureCalls,
    measureHudBand: (shadowTopPx) => {
      measureCalls.push(shadowTopPx ?? 0);
      return band;
    },
    setCaptureHidden: (on) => {
      hidden = on;
      hideStates.push(on);
    },
  };
};

const createFrameQueue = (): FrameQueue => {
  const pending: FrameRequestCallback[] = [];
  return {
    pending,
    raf: (frame) => {
      pending.push(frame);
      return pending.length;
    },
    runNext: () => {
      const frame = pending.shift();
      if (frame !== undefined) {
        return frame(0);
      }
    },
  };
};

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const finishHide = async (
  frames: FrameQueue,
  promise: Promise<HideForGrabResult>
): Promise<HideForGrabResult> => {
  frames.runNext();
  await flushMicrotasks();
  frames.runNext();
  return await promise;
};

describe("chrome visibility", () => {
  it("[I7][I17] hides before waiting two animation frames", async () => {
    const host = createTestHost();
    host.band = 96;
    const frames = createFrameQueue();
    const visibility = createChromeVisibility({ host, raf: frames.raf });
    const controller = new AbortController();
    const settled = vi.fn<() => void>();
    const promise = visibility.hideForGrab("capture-1", controller.signal);
    void promise.then(settled);

    expect({
      hidden: host.hidden,
      hideStates: host.hideStates,
      pending: frames.pending.length,
    }).toStrictEqual({ hidden: true, hideStates: [true], pending: 1 });

    frames.runNext();
    await flushMicrotasks();

    expect({
      hidden: host.hidden,
      pending: frames.pending.length,
      settled: settled.mock.calls.length,
    }).toStrictEqual({ hidden: true, pending: 1, settled: 0 });

    frames.runNext();

    await expect(promise).resolves.toStrictEqual({
      hidden: true,
      hudBandDev: 96,
    });
    expect({
      measureCalls: host.measureCalls,
      settled: settled.mock.calls.length,
    }).toStrictEqual({ measureCalls: [0], settled: 1 });
  });

  it("[I7] clears hiding for the active capture id", async () => {
    const host = createTestHost();
    const frames = createFrameQueue();
    const visibility = createChromeVisibility({ host, raf: frames.raf });
    const controller = new AbortController();

    await finishHide(
      frames,
      visibility.hideForGrab("capture-1", controller.signal)
    );
    expect(host.hidden).toBeTruthy();

    expect(visibility.showAfterGrab("capture-1")).toStrictEqual({
      shown: true,
    });
    expect(host.hidden).toBeFalsy();
  });

  it("[I7] ignores showAfterGrab for a stale capture id", async () => {
    const host = createTestHost();
    const frames = createFrameQueue();
    const visibility = createChromeVisibility({ host, raf: frames.raf });
    const controller = new AbortController();

    await finishHide(
      frames,
      visibility.hideForGrab("capture-a", controller.signal)
    );

    expect(visibility.showAfterGrab("capture-b")).toStrictEqual({
      shown: true,
    });
    expect(host.hidden).toBeTruthy();

    visibility.showAfterGrab("capture-a");
    expect(host.hidden).toBeFalsy();
  });

  it("[I13] unhides the host when the capture scope closes", async () => {
    const host = createTestHost();
    const frames = createFrameQueue();
    const scope = new Scope();
    const visibility = createChromeVisibility({ host, raf: frames.raf });
    visibility.registerRestore(scope);

    await finishHide(
      frames,
      visibility.hideForGrab("capture-1", new AbortController().signal)
    );
    expect(host.hidden).toBeTruthy();

    await scope.close();

    expect(host.hidden).toBeFalsy();
    expect(host.hideStates).toStrictEqual([true, false]);
  });

  it("[I7] rejects a hide when the signal aborts mid wait", async () => {
    const host = createTestHost();
    const frames = createFrameQueue();
    const scope = new Scope();
    const visibility = createChromeVisibility({ host, raf: frames.raf });
    visibility.registerRestore(scope);
    const controller = new AbortController();
    const promise = visibility.hideForGrab("capture-1", controller.signal);

    frames.runNext();
    await flushMicrotasks();
    expect(host.hidden).toBeTruthy();

    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(host.hidden).toBeTruthy();

    await scope.close();
    expect(host.hidden).toBeFalsy();
  });

  it("[I17] delegates HUD band measurement to the host", () => {
    const host = createTestHost();
    host.band = 77;
    const visibility = createChromeVisibility({
      host,
      raf: createFrameQueue().raf,
    });

    expect(visibility.hudBand()).toBe(77);
    expect(host.measureCalls).toStrictEqual([0]);
  });
});
