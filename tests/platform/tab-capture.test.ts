import { describe, expect, it } from "vitest";

import type { Failure } from "../../src/core/failure";
import { FailureError } from "../../src/core/failure";
import type { Pacer } from "../../src/core/pacer";
import { createPacer } from "../../src/core/pacer";
import {
  createMemoryPixelBackend,
  createRgbaFrameBlob,
} from "../../src/platform/pixels";
import type {
  CaptureRect,
  CaptureTab,
  CaptureVisibleTabOptions,
  TabCaptureBrowser,
} from "../../src/platform/tab-capture";
import {
  captureDocumentRect,
  captureViewport,
} from "../../src/platform/tab-capture";

interface CaptureCall {
  readonly options: CaptureVisibleTabOptions;
  readonly windowId: number;
}

interface FakeCaptureBrowser {
  readonly api: TabCaptureBrowser;
  readonly calls: CaptureCall[];
  readonly setCapture: (dataUrl: string, hook?: () => Promise<void>) => void;
  readonly setGetTab: (getTab: (tabId: number) => CaptureTab) => void;
}

const defaultGetTab = (): CaptureTab => ({
  active: true,
  windowId: 1,
});

const createFakeBrowser = (): FakeCaptureBrowser => {
  const calls: CaptureCall[] = [];
  let dataUrl = pngDataUrl("captured");
  let captureHook: (() => Promise<void>) | undefined;
  let getTab: (tabId: number) => CaptureTab = defaultGetTab;

  const api: TabCaptureBrowser = {
    tabs: {
      captureVisibleTab: async (windowId, options) => {
        calls.push({ options, windowId });
        if (captureHook !== undefined) {
          await captureHook();
        }
        return dataUrl;
      },
      get: (tabId) => Promise.resolve(getTab(tabId)),
    },
  };

  return {
    api,
    calls,
    setCapture: (value, hook) => {
      dataUrl = value;
      captureHook = hook;
    },
    setGetTab: (value) => {
      getTab = value;
    },
  };
};

const fastPacer = (): Pacer =>
  createPacer({ gapMs: 0, isQuotaError: () => false });

const signal = (): AbortSignal => new AbortController().signal;

const pngDataUrl = (text: string): string =>
  `data:image/png;base64,${btoa(text)}`;

const base64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCodePoint(byte);
  }
  return btoa(binary);
};

const frameDataUrl = async (width: number, height: number): Promise<string> => {
  const frame = createRgbaFrameBlob({
    data: new Uint8ClampedArray(width * height * 4),
    height,
    width,
  });
  const bytes = new Uint8Array(await frame.arrayBuffer());
  return `data:image/png;base64,${base64(bytes)}`;
};

const failureOf = (error: unknown): Failure | undefined =>
  error instanceof FailureError ? error.failure : undefined;

const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
};

describe("platform/tab-capture", () => {
  describe("viewport capture", () => {
    it("returns a PNG blob from the captured data URL", async () => {
      const fake = createFakeBrowser();
      fake.setGetTab(() => ({ active: true, windowId: 7 }));
      fake.setCapture(pngDataUrl("lasso"));

      const blob = await captureViewport(1, 7, signal(), {
        browser: fake.api,
        pacer: fastPacer(),
      });
      const text = await blob.text();

      expect(blob.type).toBe("image/png");
      expect(text).toBe("lasso");
      expect(fake.calls).toStrictEqual([
        { options: { format: "png" }, windowId: 7 },
      ]);
    });

    it.each([
      ["inactive", { active: false, windowId: 1 }],
      ["in another window", { active: true, windowId: 2 }],
    ] as const)(
      "rejects a tab that is %s before capture",
      async (_label, tab) => {
        const fake = createFakeBrowser();
        fake.setGetTab(() => tab);

        const error = await rejectionOf(
          captureViewport(1, 1, signal(), {
            browser: fake.api,
            pacer: fastPacer(),
          })
        );

        expect(failureOf(error)?.kind).toBe("tab-changed");
        expect(fake.calls).toHaveLength(0);
      }
    );

    it.each([
      ["went inactive", { active: false, windowId: 1 }],
      ["moved windows", { active: true, windowId: 2 }],
    ] as const)(
      "discards the frame when the tab %s during capture",
      async (_label, changed) => {
        let tab: CaptureTab = { active: true, windowId: 1 };
        const fake = createFakeBrowser();
        fake.setGetTab(() => tab);
        fake.setCapture(pngDataUrl("stale"), async () => {
          tab = changed;
          await Promise.resolve();
        });

        const error = await rejectionOf(
          captureViewport(1, 1, signal(), {
            browser: fake.api,
            pacer: fastPacer(),
          })
        );

        expect(failureOf(error)?.kind).toBe("tab-changed");
        expect(fake.calls).toHaveLength(1);
      }
    );

    it("re-checks a queued grab after the tab switched away", async () => {
      const tabs = new Map<number, { active: boolean; windowId: number }>([
        [1, { active: true, windowId: 1 }],
        [2, { active: true, windowId: 1 }],
      ]);
      const fake = createFakeBrowser();
      fake.setGetTab((tabId) => {
        const tab = tabs.get(tabId);
        if (tab === undefined) {
          throw new Error(`No tab with id: ${tabId}`);
        }
        return tab;
      });

      const started = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      fake.setCapture(pngDataUrl("first"), async () => {
        started.resolve(undefined);
        await release.promise;
      });

      const pacer = fastPacer();
      const first = captureViewport(1, 1, signal(), {
        browser: fake.api,
        pacer,
      });
      await started.promise;
      const second = captureViewport(2, 1, signal(), {
        browser: fake.api,
        pacer,
      });

      const secondTab = tabs.get(2);
      if (secondTab !== undefined) {
        secondTab.active = false;
      }
      release.resolve(undefined);

      const firstBlob = await first;
      const error = await rejectionOf(second);

      expect(firstBlob.type).toBe("image/png");
      expect(failureOf(error)?.kind).toBe("tab-changed");
      expect(fake.calls).toHaveLength(1);
    });

    it("never calls the browser for a queued grab that aborted", async () => {
      const fake = createFakeBrowser();
      const started = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      fake.setCapture(pngDataUrl("first"), async () => {
        started.resolve(undefined);
        await release.promise;
      });

      const pacer = fastPacer();
      const first = captureViewport(1, 1, signal(), {
        browser: fake.api,
        pacer,
      });
      await started.promise;

      const controller = new AbortController();
      const second = captureViewport(2, 1, controller.signal, {
        browser: fake.api,
        pacer,
      });
      controller.abort(new Error("cancelled"));
      release.resolve(undefined);

      await first;
      const error = await rejectionOf(second);

      expect(error).toBeDefined();
      expect(fake.calls).toHaveLength(1);
    });

    it("rejects an already-aborted signal without calling the browser", async () => {
      const fake = createFakeBrowser();
      const controller = new AbortController();
      controller.abort(new Error("cancelled"));

      const error = await rejectionOf(
        captureViewport(1, 1, controller.signal, {
          browser: fake.api,
          pacer: fastPacer(),
        })
      );

      expect(error).toBeDefined();
      expect(fake.calls).toHaveLength(0);
    });

    it("rejects a capture that is not a PNG data URL", async () => {
      const fake = createFakeBrowser();
      fake.setCapture("data:image/jpeg;base64,AAAA");

      const error = await rejectionOf(
        captureViewport(1, 1, signal(), {
          browser: fake.api,
          pacer: fastPacer(),
        })
      );

      expect(failureOf(error)?.kind).toBe("unknown");
    });
  });

  describe("document rect capture", () => {
    const rect: CaptureRect = { height: 20, width: 40, x: 0, y: 100 };
    const expectedSize = { height: 20, width: 40 };

    it("forces PNG and never sends a scale factor", async () => {
      const backend = createMemoryPixelBackend();
      const fake = createFakeBrowser();
      fake.setCapture(await frameDataUrl(40, 20));

      const blob = await captureDocumentRect(
        1,
        1,
        rect,
        expectedSize,
        signal(),
        { browser: fake.api, pacer: fastPacer(), pixelBackend: backend }
      );
      const options = fake.calls[0]?.options;

      expect(blob.type).toBe("image/png");
      expect(options).toStrictEqual({ format: "png", rect });
      expect(Object.keys(options ?? {}).toSorted()).toStrictEqual([
        "format",
        "rect",
      ]);
      expect(backend.stats.activeBitmaps).toBe(0);
    });

    it("accepts a decoded size within one pixel", async () => {
      const fake = createFakeBrowser();
      fake.setCapture(await frameDataUrl(41, 20));

      const blob = await captureDocumentRect(
        1,
        1,
        rect,
        expectedSize,
        signal(),
        {
          browser: fake.api,
          pacer: fastPacer(),
          pixelBackend: createMemoryPixelBackend(),
        }
      );

      expect(blob.type).toBe("image/png");
    });

    it.each([
      ["a 1x1 placeholder", 1, 1],
      ["an oversized frame", 42, 20],
      ["a short frame", 40, 18],
    ] as const)("declines %s [I6]", async (_label, width, height) => {
      const backend = createMemoryPixelBackend();
      const fake = createFakeBrowser();
      fake.setCapture(await frameDataUrl(width, height));

      const error = await rejectionOf(
        captureDocumentRect(1, 1, rect, expectedSize, signal(), {
          browser: fake.api,
          pacer: fastPacer(),
          pixelBackend: backend,
        })
      );

      expect(failureOf(error)).toStrictEqual({
        kind: "engine-declined",
        reason: "firefox-rect-invalid-size",
      });
      expect(backend.stats.activeBitmaps).toBe(0);
    });

    it("declines a frame that cannot be decoded", async () => {
      const fake = createFakeBrowser();
      fake.setCapture(pngDataUrl("not a frame"));

      const error = await rejectionOf(
        captureDocumentRect(1, 1, rect, expectedSize, signal(), {
          browser: fake.api,
          pacer: fastPacer(),
          pixelBackend: createMemoryPixelBackend(),
        })
      );

      expect(failureOf(error)).toStrictEqual({
        kind: "engine-declined",
        reason: "firefox-rect-decode-failed",
      });
    });

    it("rejects a tab that is not active before rendering", async () => {
      const fake = createFakeBrowser();
      fake.setGetTab(() => ({ active: false, windowId: 1 }));

      const error = await rejectionOf(
        captureDocumentRect(1, 1, rect, expectedSize, signal(), {
          browser: fake.api,
          pacer: fastPacer(),
          pixelBackend: createMemoryPixelBackend(),
        })
      );

      expect(failureOf(error)?.kind).toBe("tab-changed");
      expect(fake.calls).toHaveLength(0);
    });

    it("rejects a non-positive capture rect", async () => {
      const fake = createFakeBrowser();

      await expect(
        captureDocumentRect(
          1,
          1,
          { height: 0, width: 40, x: 0, y: 0 },
          expectedSize,
          signal(),
          { browser: fake.api, pacer: fastPacer() }
        )
      ).rejects.toThrow("must be positive");
    });
  });
});
