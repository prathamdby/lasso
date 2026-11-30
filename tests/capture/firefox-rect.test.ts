import { describe, expect, it } from "vitest";

import { firefoxRectEngine } from "../../src/capture/engines/firefox-rect";
import { stitchEngine } from "../../src/capture/engines/stitch";
import type {
  CaptureEngine,
  EngineContext,
  EnginePageMetrics,
  EnginePageSession,
  EngineProgress,
} from "../../src/capture/engines/types";
import { visibleEngine } from "../../src/capture/engines/visible";
import { enginesFor, runWithFallback } from "../../src/capture/select";
import {
  MAX_OUTPUT_DEVICE_ROWS,
  planRectChunks,
} from "../../src/core/coverage";
import { FailureError, declined } from "../../src/core/failure";
import {
  MAX_CANVAS_AREA,
  MAX_CANVAS_DIM,
  screenshotChunks,
} from "../../src/core/geometry";
import { Scope } from "../../src/core/scope";
import type { EncodedOutput } from "../../src/image/encode";
import type { ActionStatus } from "../../src/platform/action-status";
import type { Capabilities } from "../../src/platform/capabilities";
import type { MemoryPixelBackend } from "../../src/platform/pixels";
import {
  createMemoryPixelBackend,
  createRgbaFrameBlob,
} from "../../src/platform/pixels";
import type { CaptureRect, PixelSize } from "../../src/platform/tab-capture";
import { asCaptureId } from "../../src/protocol/envelope";
import type { CaptureJob } from "../../src/protocol/ops";

const CAPTURE_ID = asCaptureId("capture-firefox-rect-test");
const TAB_ID = 11;
const WINDOW_ID = 5;
const FULL_PAGE_JOB: CaptureJob = { action: "save", mode: "fullpage" };
const CHUNK_DEVICE_PX = 800;
const VIEWPORT_WIDTH = 1000;
const VIEWPORT_HEIGHT = 800;
const PAGE_HEIGHT = 1600;

const CHROME_CAPABILITIES: Capabilities = {
  browser: "chrome",
  clipboard: "sw-navigator",
  downloads: "offscreen",
  encoders: { jpeg: true, webp: true },
  limits: {
    maxCanvasArea: MAX_CANVAS_AREA,
    maxCanvasDim: MAX_CANVAS_DIM,
    maxRectChunkDevicePx: CHUNK_DEVICE_PX,
  },
  rectCapture: false,
};

const FIREFOX_CAPABILITIES: Capabilities = {
  ...CHROME_CAPABILITIES,
  browser: "firefox",
  clipboard: "firefox-image-data",
  downloads: "background-url",
  rectCapture: true,
};

const metricsFor = (
  overrides: Partial<EnginePageMetrics> = {}
): EnginePageMetrics => ({
  contentOffsetXCss: 0,
  dpr: 1,
  pageHeightCss: PAGE_HEIGHT,
  pageWidthCss: VIEWPORT_WIDTH,
  rtl: false,
  scrollbarWidthCss: 0,
  scrollX: 0,
  scrollY: 0,
  viewportHeightCss: VIEWPORT_HEIGHT,
  viewportWidthCss: VIEWPORT_WIDTH,
  ...overrides,
});

const solidBlob = (width: number, height: number): Blob => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let offset = 0; offset < data.length; offset += 4) {
    data[offset] = 11;
    data[offset + 1] = 22;
    data[offset + 2] = 33;
    data[offset + 3] = 255;
  }
  return createRgbaFrameBlob({ data, height, width });
};

interface FakePage {
  readonly session: EnginePageSession;
  readonly events: string[];
  readonly hidden: () => boolean;
}

const createFakePage = (
  metrics: EnginePageMetrics,
  events: string[],
  hudBandDev = 52
): FakePage => {
  let hidden = false;
  const session: EnginePageSession = {
    beginCapture: (_captureId, mode) => {
      events.push(`begin:${mode}`);
      return Promise.resolve({ started: true });
    },
    endCapture: () => {
      hidden = false;
      events.push("end");
      return Promise.resolve({ ended: true });
    },
    hideForGrab: () => {
      hidden = true;
      events.push("hide");
      return Promise.resolve({ hidden: true, hudBandDev });
    },
    measurePage: () => {
      events.push("measure");
      return Promise.resolve(metrics);
    },
    prepareFullPage: () => {
      events.push("prepare");
      return Promise.resolve({ hudBandDev, metrics });
    },
    scrollAndPin: (_captureId, targetY) => {
      events.push(`scroll:${targetY}`);
      return Promise.resolve({
        actualY: targetY,
        hudBandDev,
        pageHeightCss: metrics.pageHeightCss,
        viewportHeightCss: metrics.viewportHeightCss,
      });
    },
    showAfterGrab: () => {
      hidden = false;
      events.push("show");
      return Promise.resolve({ shown: true });
    },
  };
  return { events, hidden: () => hidden, session };
};

interface ChunkCall {
  readonly expectedSize: PixelSize;
  readonly hidden: boolean;
  readonly rect: CaptureRect;
}

type ChunkResponder = (call: ChunkCall, index: number) => Blob | Promise<Blob>;

interface ProgressCall {
  readonly done: number;
  readonly total: number;
}

interface Harness {
  readonly backend: MemoryPixelBackend;
  readonly calls: ChunkCall[];
  readonly events: string[];
  readonly page: FakePage;
  readonly commits: () => number;
  readonly captured: () => number;
  readonly progressCalls: readonly ProgressCall[];
  readonly clears: () => number;
  readonly flags: () => number;
  readonly viewportCalls: () => number;
  readonly contextFor: (scope: Scope) => EngineContext;
}

interface HarnessOptions {
  readonly responder?: ChunkResponder;
  readonly metrics?: EnginePageMetrics;
  readonly events?: string[];
}

const createHarness = (options: HarnessOptions = {}): Harness => {
  const events = options.events ?? [];
  const metrics = options.metrics ?? metricsFor();
  const page = createFakePage(metrics, events);
  const backend = createMemoryPixelBackend();
  const calls: ChunkCall[] = [];
  const progressCalls: ProgressCall[] = [];
  let commits = 0;
  let captured = 0;
  let clears = 0;
  let flags = 0;
  let viewportCalls = 0;

  const responder: ChunkResponder =
    options.responder ??
    ((call) => solidBlob(call.expectedSize.width, call.expectedSize.height));

  const actionStatus: ActionStatus = {
    clear: () => {
      clears += 1;
      events.push("clear");
    },
    flag: () => {
      flags += 1;
    },
    progress: (_tabId, done, total) => {
      progressCalls.push({ done, total });
    },
  };

  const contextFor = (scope: Scope): EngineContext => ({
    action: "save",
    actionStatus,
    capabilities: FIREFOX_CAPABILITIES,
    captureDocumentRect: async (
      _tabId,
      _windowId,
      rect,
      expectedSize,
      signal
    ) => {
      signal.throwIfAborted();
      const call: ChunkCall = {
        expectedSize,
        hidden: page.hidden(),
        rect,
      };
      calls.push(call);
      events.push(`chunk:${calls.length - 1}`);
      return await responder(call, calls.length - 1);
    },
    captureId: CAPTURE_ID,
    captureViewport: (_tabId, _windowId, signal) => {
      signal.throwIfAborted();
      viewportCalls += 1;
      events.push(`stitch-grab:${viewportCalls}`);
      return Promise.resolve(solidBlob(VIEWPORT_WIDTH, VIEWPORT_HEIGHT));
    },
    format: "png",
    onCaptured: () => {
      captured += 1;
    },
    onCommit: () => {
      commits += 1;
    },
    onProgress: (progress: EngineProgress) => {
      events.push(`progress:${progress.phase}`);
    },
    page: page.session,
    pixels: backend,
    scope,
    signal: scope.signal,
    tabId: TAB_ID,
    windowId: WINDOW_ID,
  });

  return {
    backend,
    calls,
    captured: () => captured,
    clears: () => clears,
    commits: () => commits,
    contextFor,
    events,
    flags: () => flags,
    page,
    progressCalls,
    viewportCalls: () => viewportCalls,
  };
};

const runDirect = async (harness: Harness): Promise<EncodedOutput> => {
  const scope = new Scope();
  try {
    return await firefoxRectEngine.run(
      FULL_PAGE_JOB,
      harness.contextFor(scope)
    );
  } finally {
    await scope.close();
  }
};

const runDirectFailure = async (harness: Harness): Promise<unknown> => {
  const scope = new Scope();
  try {
    await firefoxRectEngine.run(FULL_PAGE_JOB, harness.contextFor(scope));
    return null;
  } catch (error) {
    return error;
  } finally {
    await scope.close();
  }
};

const runFallback = async (harness: Harness): Promise<EncodedOutput> => {
  const scope = new Scope();
  try {
    return await runWithFallback(
      [firefoxRectEngine, stitchEngine],
      FULL_PAGE_JOB,
      harness.contextFor(scope)
    );
  } finally {
    await scope.close();
  }
};

const runFallbackFailure = async (harness: Harness): Promise<unknown> => {
  const scope = new Scope();
  try {
    await runWithFallback(
      [firefoxRectEngine, stitchEngine],
      FULL_PAGE_JOB,
      harness.contextFor(scope)
    );
    return null;
  } catch (error) {
    return error;
  } finally {
    await scope.close();
  }
};

const expectNoLeaks = (backend: MemoryPixelBackend): void => {
  expect(backend.stats.activeBitmaps).toBe(0);
  expect(backend.stats.activeSurfaces).toBe(0);
  expect(backend.stats.openBitmaps).toBe(backend.stats.closedBitmaps);
};

const requirePart = (output: EncodedOutput): Blob => {
  const [part] = output.parts;
  if (part === undefined) {
    throw new RangeError("expected one encoded part");
  }
  return part.blob;
};

const expectedChunks = planRectChunks({
  dpr: 1,
  maxChunkDevicePx: CHUNK_DEVICE_PX,
  maxDeviceRows: MAX_OUTPUT_DEVICE_ROWS,
  pageHeightCss: PAGE_HEIGHT,
});

describe("firefox-rect engine", () => {
  it("[I6] requests exactly the chunks planned for the page", async () => {
    const harness = createHarness();
    const output = await runDirect(harness);

    const expectedRects = expectedChunks.chunks.map((chunk) => ({
      height: chunk.height,
      width: VIEWPORT_WIDTH,
      x: 0,
      y: chunk.y,
    }));
    expect(expectedChunks.chunks).toStrictEqual(
      screenshotChunks(PAGE_HEIGHT, 1, CHUNK_DEVICE_PX)
    );
    expect(harness.calls.map((call) => call.rect)).toStrictEqual(expectedRects);
    expect(harness.calls.map((call) => call.expectedSize)).toStrictEqual(
      expectedChunks.chunks.map((chunk) => ({
        height: Math.round(chunk.height),
        width: VIEWPORT_WIDTH,
      }))
    );
    expect(output).toMatchObject({
      height: PAGE_HEIGHT,
      mime: "image/png",
      width: VIEWPORT_WIDTH,
    });
    expect(requirePart(output)).toBeInstanceOf(Blob);
    expectNoLeaks(harness.backend);
  });

  it("keeps the HUD hidden through every chunk and returns it at encoding", async () => {
    const harness = createHarness();
    const output = await runDirect(harness);

    expect({
      captured: harness.captured(),
      clears: harness.clears(),
      commits: harness.commits(),
      flags: harness.flags(),
      hidden: harness.page.hidden(),
      hiddenDuringChunks: harness.calls.every((call) => call.hidden),
      outputHeight: output.height,
      progress: harness.progressCalls,
    }).toStrictEqual({
      captured: 0,
      clears: 1,
      commits: 1,
      flags: 0,
      hidden: false,
      hiddenDuringChunks: true,
      outputHeight: PAGE_HEIGHT,
      progress: [
        { done: 1, total: 2 },
        { done: 2, total: 2 },
      ],
    });
    expect(harness.events).toStrictEqual([
      "begin:fullpage",
      "prepare",
      "scroll:0",
      "hide",
      "chunk:0",
      "chunk:1",
      "show",
      "clear",
      "progress:encoding",
      "end",
    ]);
    expectNoLeaks(harness.backend);
  });

  it("[I6] rejects a 1x1 placeholder before the first commit", async () => {
    const harness = createHarness({
      responder: () => solidBlob(1, 1),
    });
    const failure = await runDirectFailure(harness);

    expect(failure).toBeInstanceOf(FailureError);
    expect((failure as FailureError).failure).toStrictEqual({
      kind: "engine-declined",
      reason: "firefox-rect-invalid",
    });
    expect(harness.commits()).toBe(0);
    expect(harness.page.hidden()).toBeFalsy();
    expectNoLeaks(harness.backend);
  });

  it("[I6] rejects a mismatched chunk size before the first commit", async () => {
    const harness = createHarness({
      responder: () => solidBlob(VIEWPORT_WIDTH, 700),
    });
    const failure = await runDirectFailure(harness);

    expect(failure).toBeInstanceOf(FailureError);
    expect((failure as FailureError).failure).toStrictEqual({
      kind: "engine-declined",
      reason: "firefox-rect-invalid",
    });
    expect(harness.commits()).toBe(0);
    expectNoLeaks(harness.backend);
  });

  it("[I6] falls back to stitch when the rect engine declines", async () => {
    const harness = createHarness({
      responder: () => solidBlob(1, 1),
    });
    const output = await runFallback(harness);

    const firstEnd = harness.events.indexOf("end");
    const secondBegin = harness.events.lastIndexOf("begin:fullpage");
    expect({
      calls: harness.calls.length,
      commits: harness.commits(),
      hidden: harness.page.hidden(),
      secondBeginAfterEnd: secondBegin > firstEnd,
      viewportCalls: harness.viewportCalls(),
    }).toStrictEqual({
      calls: 1,
      commits: 1,
      hidden: false,
      secondBeginAfterEnd: true,
      viewportCalls: 2,
    });
    expect(output).toMatchObject({
      height: PAGE_HEIGHT,
      mime: "image/png",
      width: VIEWPORT_WIDTH,
    });
    expectNoLeaks(harness.backend);
  });

  it("does not fall back once the first chunk is committed", async () => {
    const harness = createHarness({
      responder: (_call, index) =>
        index === 0
          ? solidBlob(VIEWPORT_WIDTH, VIEWPORT_HEIGHT)
          : solidBlob(VIEWPORT_WIDTH, 700),
    });
    const failure = await runFallbackFailure(harness);

    expect(failure).toBeInstanceOf(FailureError);
    expect((failure as FailureError).failure).toMatchObject({
      actual: 700,
      expected: VIEWPORT_HEIGHT,
      kind: "zoom-changed",
    });
    expect({
      calls: harness.calls.length,
      commits: harness.commits(),
      hidden: harness.page.hidden(),
      viewportCalls: harness.viewportCalls(),
    }).toStrictEqual({
      calls: 2,
      commits: 1,
      hidden: false,
      viewportCalls: 0,
    });
    expectNoLeaks(harness.backend);
  });
});

describe("engine selection", () => {
  it("uses only the visible engine for single-frame captures", () => {
    for (const mode of ["visible", "element", "freestyle"] as const) {
      expect(
        enginesFor({ action: "save", mode }, FIREFOX_CAPABILITIES).map(
          (engine) => engine.id
        )
      ).toStrictEqual(["visible"]);
    }
    expect(visibleEngine.id).toBe("visible");
  });

  it("keeps Chromium on stitch only and puts Firefox rect first", () => {
    expect(
      enginesFor(FULL_PAGE_JOB, CHROME_CAPABILITIES).map((engine) => engine.id)
    ).toStrictEqual(["stitch"]);
    expect(
      enginesFor(FULL_PAGE_JOB, FIREFOX_CAPABILITIES).map((engine) => engine.id)
    ).toStrictEqual(["firefox-rect", "stitch"]);
  });

  it("falls back only on a decline before the commit point", async () => {
    const order: string[] = [];
    const declining: CaptureEngine = {
      id: "firefox-rect",
      run: () => {
        order.push("declined");
        throw new FailureError(declined("not-today"));
      },
    };
    const succeeding: CaptureEngine = {
      id: "stitch",
      run: () => {
        order.push("succeeded");
        return Promise.resolve({
          height: 1,
          mime: "image/png",
          parts: [],
          width: 1,
        });
      },
    };

    const scope = new Scope();
    try {
      const output = await runWithFallback(
        [declining, succeeding],
        FULL_PAGE_JOB,
        createHarness().contextFor(scope)
      );
      expect(output.height).toBe(1);
    } finally {
      await scope.close();
    }
    expect(order).toStrictEqual(["declined", "succeeded"]);
  });

  it("propagates a decline after an engine committed", async () => {
    const order: string[] = [];
    const lateDecline: CaptureEngine = {
      id: "firefox-rect",
      run: (_job, ctx) => {
        ctx.onCommit?.();
        throw new FailureError(declined("late"));
      },
    };
    const next: CaptureEngine = {
      id: "stitch",
      run: () => {
        order.push("next");
        return Promise.resolve({
          height: 1,
          mime: "image/png",
          parts: [],
          width: 1,
        });
      },
    };

    const scope = new Scope();
    let failure: unknown = null;
    try {
      await runWithFallback(
        [lateDecline, next],
        FULL_PAGE_JOB,
        createHarness().contextFor(scope)
      );
    } catch (error) {
      failure = error;
    } finally {
      await scope.close();
    }

    expect(order).toStrictEqual([]);
    expect(failure).toBeInstanceOf(FailureError);
    expect((failure as FailureError).failure).toMatchObject({
      kind: "engine-declined",
      reason: "late",
    });
  });
});
