/**
 * §11.3 cancellation and fault sweep.
 *
 * For each engine, a clean baseline run records every await point. Every point
 * is then replayed with a cancel, a thrown error, a port disconnect, a late
 * acquisition, and a stale restore from the previous run. Each iteration
 * asserts the resource lifetime of §9: the run terminates, every acquired
 * frame and surface is released once, the page is restored and unhidden, the
 * stale generation is ignored, and the pacer accepts another call.
 *
 * The page is a faithful `CaptureId`-gated state machine: only the current
 * generation may touch scroll, hidden state, or the fixed-element pin. The
 * pixel source and the capture calls are gated; delivery is immediate so the
 * recorded await points are exactly the engine's.
 */

import { describe, expect, it } from "vitest";

import type { Coordinator } from "../../src/capture/coordinator";
import { createCoordinator } from "../../src/capture/coordinator";
import type {
  EngineId,
  EnginePageMetrics,
} from "../../src/capture/engines/types";
import { MAX_CANVAS_AREA, MAX_CANVAS_DIM } from "../../src/core/geometry";
import { createPacer } from "../../src/core/pacer";
import { Scope } from "../../src/core/scope";
import { iterate } from "../../src/core/steps";
import type { Capabilities } from "../../src/platform/capabilities";
import type {
  DownloadManager,
  SaveOutcome,
} from "../../src/platform/downloads";
import * as pixelBackend from "../../src/platform/pixels";
import type { CaptureRect, PixelSize } from "../../src/platform/tab-capture";
import type { PageSession } from "../../src/protocol/channel";
import * as envelope from "../../src/protocol/envelope";
import type {
  CaptureJob,
  PageOpKind,
  PageOpRequest,
  PageOpResponse,
  PageOpResultByKind,
  SessionEvent,
} from "../../src/protocol/ops";

const WIDTH = 8;
const VIEWPORT_HEIGHT = 20;
const PAGE_HEIGHT = 60;
const TAB_ID = 31;
const WINDOW_ID = 2;
const PACER_TIMEOUT_MS = 500;

const CHROME_CAPABILITIES: Capabilities = {
  browser: "chrome",
  clipboard: "sw-navigator",
  downloads: "offscreen",
  encoders: { jpeg: true, webp: true },
  limits: {
    maxCanvasArea: MAX_CANVAS_AREA,
    maxCanvasDim: MAX_CANVAS_DIM,
    maxRectChunkDevicePx: VIEWPORT_HEIGHT,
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

const METRICS: EnginePageMetrics = {
  contentOffsetXCss: 0,
  dpr: 1,
  pageHeightCss: PAGE_HEIGHT,
  pageWidthCss: WIDTH,
  rtl: false,
  scrollbarWidthCss: 0,
  scrollX: 0,
  scrollY: 0,
  viewportHeightCss: VIEWPORT_HEIGHT,
  viewportWidthCss: WIDTH,
};

const noop = (): void => {
  // Intentionally empty: these fakes have nothing to do.
};

const FAULTS = ["cancel", "error", "disconnect", "late", "stale"] as const;

type FaultKind = (typeof FAULTS)[number];

interface GateOptions {
  readonly mode: "record" | "fault";
  readonly faultIndex: number | undefined;
  readonly onFault:
    | ((label: string, index: number) => Promise<void>)
    | undefined;
}

interface Gates {
  readonly labels: string[];
  readonly pass: (label: string) => Promise<void>;
}

const createGates = (options: GateOptions): Gates => {
  const labels: string[] = [];
  let count = 0;

  const pass = async (label: string): Promise<void> => {
    const index = count;
    count += 1;
    if (options.mode === "record") {
      labels.push(label);
      return;
    }
    if (index !== options.faultIndex) {
      return;
    }
    if (options.onFault === undefined) {
      return;
    }
    await options.onFault(label, index);
  };

  return { labels, pass };
};

interface TrackedFrame {
  readonly closeCalls: () => number;
}

interface TrackedSurface {
  readonly released: () => boolean;
}

interface TrackingBackend {
  readonly pixels: pixelBackend.PixelBackend;
  readonly frames: TrackedFrame[];
  readonly surfaces: TrackedSurface[];
  readonly stats: () => pixelBackend.MemoryPixelStats;
}

const createTrackingBackend = (
  memory: pixelBackend.MemoryPixelBackend,
  gates: Gates
): TrackingBackend => {
  const frames: TrackedFrame[] = [];
  const surfaces: TrackedSurface[] = [];
  let decodeIndex = 0;
  let encodeIndex = 0;

  const pixels: pixelBackend.PixelBackend = {
    decode: async (blob, crop) => {
      const index = decodeIndex;
      decodeIndex += 1;
      await gates.pass(`pixel.decode#${index}`);
      const frame = await memory.decode(blob, crop);
      let closeCalls = 0;
      const rawClose = frame.close;
      frames.push({
        closeCalls: () => closeCalls,
      });
      Object.defineProperty(frame, "close", {
        configurable: true,
        value: () => {
          closeCalls += 1;
          rawClose();
        },
        writable: true,
      });
      return frame;
    },
    createSurface: (width, height) => {
      const surface = memory.createSurface(width, height);
      let released = false;
      surfaces.push({ released: () => released });
      return {
        draw: (frame, src, dst) => {
          surface.draw(frame, src, dst);
        },
        encode: async (mime, quality) => {
          const index = encodeIndex;
          encodeIndex += 1;
          await gates.pass(`pixel.encode#${index}`);
          return quality === undefined
            ? await surface.encode(mime)
            : await surface.encode(mime, quality);
        },
        fill: (color) => {
          surface.fill(color);
        },
        get height(): number {
          return surface.height;
        },
        readRows: (sy, rows) => surface.readRows(sy, rows),
        release: () => {
          released = true;
          surface.release();
        },
        get width(): number {
          return surface.width;
        },
      };
    },
  };

  return {
    frames,
    pixels,
    stats: () => memory.stats,
    surfaces,
  };
};

const restoreError = (message: string): envelope.ProtocolError =>
  new envelope.ProtocolError("disconnected", message);

interface FakePageOptions {
  readonly gates: Gates;
  readonly metrics: EnginePageMetrics;
  readonly hudBandDev: number;
}

interface FakePage {
  readonly session: PageSession;
  readonly events: SessionEvent[];
  readonly ops: PageOpRequest[];
  readonly hidden: () => boolean;
  readonly scrollY: () => number;
  readonly current: () => envelope.CaptureId | undefined;
  readonly endCalls: () => number;
  readonly endApplied: () => number;
  readonly staleEnds: () => number;
  readonly beginCalls: () => number;
  readonly dead: () => boolean;
  readonly suppressNextEnd: () => void;
  readonly forceBegin: (captureId: envelope.CaptureId) => void;
  readonly applyPendingStale: () => "none" | "stale" | "applied";
  readonly onBegin: (handler: (captureId: envelope.CaptureId) => void) => void;
}

const createFakePage = (options: FakePageOptions): FakePage => {
  const { gates, metrics, hudBandDev } = options;
  const nonce = envelope.createDocumentNonce();
  const scope = new Scope({ label: "sweep-page" });
  const events: SessionEvent[] = [];
  const ops: PageOpRequest[] = [];
  const beginHandlers = new Set<(captureId: envelope.CaptureId) => void>();
  let current: envelope.CaptureId | undefined;
  let lastEnded: envelope.CaptureId | undefined;
  let pendingStale: envelope.CaptureId | undefined;
  let suppressEnd = false;
  let hidden = false;
  let scrollY = 0;
  let originalScrollY = 0;
  let endCalls = 0;
  let endApplied = 0;
  let staleEnds = 0;
  let beginCalls = 0;
  let closed = false;

  const restore = (): void => {
    hidden = false;
    scrollY = originalScrollY;
  };

  const requireCurrent = (op: PageOpRequest): void => {
    if (current === undefined || current !== op.captureId) {
      throw new envelope.ProtocolError(
        "stale",
        `${op.kind} belongs to a stale capture`
      );
    }
  };

  const apply = (op: PageOpRequest): PageOpResponse => {
    switch (op.kind) {
      case "beginCapture": {
        if (current !== undefined && current !== op.captureId) {
          restore();
        }
        originalScrollY = scrollY;
        current = op.captureId;
        lastEnded = undefined;
        beginCalls += 1;
        for (const handler of beginHandlers) {
          handler(op.captureId);
        }
        return { started: true };
      }
      case "endCapture": {
        if (current === op.captureId && suppressEnd) {
          suppressEnd = false;
          pendingStale = op.captureId;
          return { ended: true };
        }
        if (current === op.captureId) {
          restore();
          current = undefined;
          lastEnded = op.captureId;
          endApplied += 1;
          return { ended: true };
        }
        if (lastEnded === op.captureId) {
          return { ended: true };
        }
        throw new envelope.ProtocolError(
          "stale",
          "endCapture belongs to a stale capture"
        );
      }
      case "hideForGrab": {
        requireCurrent(op);
        hidden = true;
        return { hidden: true, hudBandDev };
      }
      case "showAfterGrab": {
        requireCurrent(op);
        hidden = false;
        return { shown: true };
      }
      case "measurePage": {
        requireCurrent(op);
        return metrics;
      }
      case "prepareFullPage": {
        requireCurrent(op);
        return { hudBandDev, metrics };
      }
      case "scrollAndPin": {
        requireCurrent(op);
        scrollY = op.targetY;
        return {
          actualY: op.targetY,
          hudBandDev,
          pageHeightCss: metrics.pageHeightCss,
          viewportHeightCss: metrics.viewportHeightCss,
        };
      }
      case "measureHudBand": {
        requireCurrent(op);
        return { hudBandDev };
      }
      case "saveViaAnchor": {
        requireCurrent(op);
        return { saved: true };
      }
      default: {
        throw new envelope.ProtocolError("invalid", "Unsupported page op");
      }
    }
  };

  const callPageOp = async <Kind extends PageOpKind>(
    op: Extract<PageOpRequest, { kind: Kind }>,
    signal?: AbortSignal
  ): Promise<PageOpResultByKind[Kind]> => {
    ops.push(op);
    if (op.kind === "endCapture") {
      endCalls += 1;
    }
    if (closed || scope.signal.aborted) {
      throw restoreError("The page port is disconnected");
    }
    // Restores are never fault points: a cancelled run must be able to send
    // its one restore through the still-open port.
    if (op.kind !== "endCapture") {
      await gates.pass(`page.${op.kind}`);
    }
    if (closed || scope.signal.aborted) {
      throw restoreError("The page port is disconnected");
    }
    if (signal?.aborted === true) {
      throw new envelope.ProtocolError("aborted", "The page op was aborted");
    }
    return apply(op) as PageOpResultByKind[Kind];
  };

  const session: PageSession = {
    callPageOp,
    close: async () => {
      closed = true;
      await scope.close();
    },
    get connected() {
      return !(closed || scope.signal.aborted);
    },
    nonce,
    onCommand: () => noop,
    onRaw: () => noop,
    scope,
    sendEvent: (event) => {
      events.push(event);
    },
    sendRaw: noop,
    tabId: TAB_ID,
  };

  return {
    applyPendingStale: () => {
      if (pendingStale === undefined) {
        return "none";
      }
      const staleId = pendingStale;
      pendingStale = undefined;
      if (current === staleId) {
        restore();
        current = undefined;
        lastEnded = staleId;
        endApplied += 1;
        return "applied";
      }
      staleEnds += 1;
      return "stale";
    },
    beginCalls: () => beginCalls,
    current: () => current,
    dead: () => closed || scope.signal.aborted,
    endApplied: () => endApplied,
    endCalls: () => endCalls,
    events,
    forceBegin: (captureId) => {
      originalScrollY = scrollY;
      current = captureId;
    },
    hidden: () => hidden,
    onBegin: (handler) => {
      beginHandlers.add(handler);
    },
    ops,
    scrollY: () => scrollY,
    session,
    staleEnds: () => staleEnds,
    suppressNextEnd: () => {
      suppressEnd = true;
    },
  };
};

interface FakeDownloads {
  readonly manager: DownloadManager;
  readonly calls: () => number;
}

const createFakeDownloads = (): FakeDownloads => {
  let calls = 0;
  const manager: DownloadManager = {
    dispose: noop,
    handleDownloadChanged: noop,
    saveBlob: (): Promise<SaveOutcome> => {
      calls += 1;
      return Promise.resolve({ downloadId: calls, ok: true });
    },
  };
  return { calls: () => calls, manager };
};

const drainTicks = async (turns = 4): Promise<void> => {
  if (turns <= 0) {
    return;
  }
  const tick = Promise.withResolvers<undefined>();
  setTimeout(() => {
    tick.resolve(undefined);
  }, 0);
  await tick.promise;
  await drainTicks(turns - 1);
};

const createTimeout = (
  ms: number
): { readonly promise: Promise<"timeout">; readonly cancel: () => void } => {
  const deferred = Promise.withResolvers<"timeout">();
  const timer = setTimeout(() => {
    deferred.resolve("timeout");
  }, ms);
  return {
    cancel: () => {
      clearTimeout(timer);
    },
    promise: deferred.promise,
  };
};

interface EnvironmentOptions {
  readonly engine: EngineId;
  readonly faultIndex?: number;
  readonly fault?: FaultKind;
  readonly baseline?: boolean;
}

interface Environment {
  readonly coordinator: Coordinator;
  readonly page: FakePage;
  readonly gates: Gates;
  readonly pacer: ReturnType<typeof createPacer>;
  readonly backend: TrackingBackend;
  readonly downloads: FakeDownloads;
  readonly start: () => Promise<envelope.CaptureId>;
  readonly dispose: () => Promise<void>;
}

const createEnvironment = (options: EnvironmentOptions): Environment => {
  const { engine } = options;
  const caps =
    engine === "firefox-rect" ? FIREFOX_CAPABILITIES : CHROME_CAPABILITIES;
  const job: CaptureJob =
    engine === "visible"
      ? { action: "save", mode: "visible" }
      : { action: "save", mode: "fullpage" };
  const memory = pixelBackend.createMemoryPixelBackend();
  const blobs = new Map<string, Blob>();
  const downloads = createFakeDownloads();
  const pacer = createPacer({
    gapMs: 0,
    isQuotaError: () => false,
    retryMs: 0,
  });

  const runtime: {
    coordinator: Coordinator | undefined;
    page: FakePage | undefined;
    captureId: envelope.CaptureId | undefined;
  } = {
    captureId: undefined,
    coordinator: undefined,
    page: undefined,
  };
  const captureReady = Promise.withResolvers<envelope.CaptureId>();

  const blobFor = (width: number, height: number): Blob => {
    const key = `${width}x${height}`;
    const existing = blobs.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const data = new Uint8ClampedArray(width * height * 4);
    for (let offset = 0; offset < data.length; offset += 4) {
      data[offset] = 12;
      data[offset + 1] = 34;
      data[offset + 2] = 56;
      data[offset + 3] = 255;
    }
    const blob = pixelBackend.createRgbaFrameBlob({ data, height, width });
    blobs.set(key, blob);
    return blob;
  };

  const onFault = async (label: string, _index: number): Promise<void> => {
    const id = runtime.captureId ?? (await captureReady.promise);
    const { coordinator, page } = runtime;
    if (coordinator === undefined || page === undefined) {
      throw new Error("The sweep environment is not wired");
    }
    switch (options.fault) {
      case "cancel": {
        await coordinator.cancel(id);
        return;
      }
      case "error": {
        throw new Error("Injected await-point failure");
      }
      case "disconnect": {
        await coordinator.onSessionDisconnected(TAB_ID, page.session.nonce);
        if (label.startsWith("page.")) {
          throw restoreError("Injected port disconnect");
        }
        return;
      }
      case "late": {
        await coordinator.cancel(id);
        return;
      }
      case "stale": {
        if (label === "page.beginCapture") {
          page.forceBegin(id);
        }
        page.suppressNextEnd();
        await coordinator.cancel(id);
        return;
      }
      default: {
        throw new Error("The sweep received an unknown fault");
      }
    }
  };

  const gates = createGates({
    faultIndex: options.faultIndex,
    mode: options.baseline === true ? "record" : "fault",
    onFault,
  });
  const page = createFakePage({ gates, hudBandDev: 0, metrics: METRICS });
  runtime.page = page;
  const backend = createTrackingBackend(memory, gates);

  const captureViewport = async (
    _tabId: number,
    _windowId: number,
    signal: AbortSignal
  ): Promise<Blob> =>
    await pacer.run(async () => {
      await gates.pass("capture.viewport");
      // The frame is allowed to resolve after an abort; the engine must close
      // it or its scope must. Checking the signal here would hide that case.
      void signal;
      return blobFor(WIDTH, VIEWPORT_HEIGHT);
    }, signal);

  const captureDocumentRect = async (
    _tabId: number,
    _windowId: number,
    _rect: CaptureRect,
    expectedSize: PixelSize,
    signal: AbortSignal
  ): Promise<Blob> =>
    await pacer.run(async () => {
      await gates.pass("capture.rect");
      void signal;
      return blobFor(expectedSize.width, expectedSize.height);
    }, signal);

  const coordinator = createCoordinator({
    capabilities: caps,
    captureDocumentRect,
    captureViewport,
    downloads: downloads.manager,
    pixels: backend.pixels,
    progressIntervalMs: 60_000,
  });
  runtime.coordinator = coordinator;

  const start = async (): Promise<envelope.CaptureId> => {
    const result = await coordinator.start(page.session, job, {
      delivery: "save",
      format: "png",
      windowId: WINDOW_ID,
    });
    runtime.captureId = result.captureId;
    captureReady.resolve(result.captureId);
    return result.captureId;
  };

  const dispose = async (): Promise<void> => {
    await coordinator.dispose();
    await page.session.close();
  };

  return {
    backend,
    coordinator,
    dispose,
    downloads,
    gates,
    page,
    pacer,
    start,
  };
};

const terminalEvent = (
  events: readonly SessionEvent[],
  captureId: envelope.CaptureId
): SessionEvent | undefined =>
  events.find(
    (event) =>
      (event.kind === "done" || event.kind === "failed") &&
      event.captureId === captureId
  );

const expectLateAcquisitionCleanup = (
  environment: Environment,
  label: string,
  fault: FaultKind
): void => {
  if (fault !== "late" || !label.startsWith("pixel.decode")) {
    return;
  }
  expect({
    frames: environment.backend.frames.length > 0,
    allClosedOnce: environment.backend.frames.every(
      (frame) => frame.closeCalls() === 1
    ),
  }).toStrictEqual({ allClosedOnce: true, frames: true });
};

const expectSettledResources = (environment: Environment): void => {
  const stats = environment.backend.stats();
  const unclosedFrames = environment.backend.frames.filter(
    (frame) => frame.closeCalls() !== 1
  );
  const unreleasedSurfaces = environment.backend.surfaces.filter(
    (surface) => !surface.released()
  );
  expect({
    activeSurfaces: stats.activeSurfaces,
    closedBitmaps: stats.closedBitmaps,
    openBitmaps: stats.openBitmaps,
    unclosedFrames: unclosedFrames.length,
    unreleasedSurfaces: unreleasedSurfaces.length,
  }).toStrictEqual({
    activeSurfaces: 0,
    closedBitmaps: stats.openBitmaps,
    openBitmaps: stats.openBitmaps,
    unclosedFrames: 0,
    unreleasedSurfaces: 0,
  });
};

const expectPacerAlive = async (environment: Environment): Promise<void> => {
  const timeout = createTimeout(PACER_TIMEOUT_MS);
  const { signal } = new AbortController();
  const result = await Promise.race([
    environment.pacer.run(async () => {
      await Promise.resolve();
      return "alive";
    }, signal),
    timeout.promise,
  ]);
  timeout.cancel();
  expect(result).toBe("alive");
};

const failureKindOf = (event: SessionEvent | undefined): string | undefined =>
  event?.kind === "failed" ? event.failure.kind : event?.kind;

const expectedOutcome = (
  engine: EngineId,
  label: string,
  fault: FaultKind
): "cancelled" | "sw-interrupted" | "unknown" | "done" => {
  if (fault === "cancel" || fault === "late") {
    return "cancelled";
  }
  if (fault === "disconnect") {
    return "sw-interrupted";
  }
  if (
    fault === "error" &&
    engine === "firefox-rect" &&
    label === "pixel.decode#0"
  ) {
    // A pre-commit decode failure is an engine decline; the selector falls
    // back to stitch, which completes the capture.
    return "done";
  }
  return "unknown";
};

const beginCallsFor = (
  fallback: boolean,
  failedBeforeBegin: boolean
): number => {
  if (fallback) {
    return 2;
  }
  if (failedBeforeBegin) {
    return 0;
  }
  return 1;
};

interface RunResult {
  readonly captureId: envelope.CaptureId;
  readonly terminal: SessionEvent | undefined;
  readonly endCalls: number;
  readonly beginCalls: number;
}

const runOnce = async (environment: Environment): Promise<RunResult> => {
  const captureId = await environment.start();
  await environment.coordinator.whenSettled(captureId);
  // A cancelled begin can acknowledge after the run scope closed; the page
  // adapter then sends its one late restore. Let that microtask chain finish
  // before the sweep reads the page generation's counters.
  await drainTicks();
  return {
    beginCalls: environment.page.beginCalls(),
    captureId,
    endCalls: environment.page.endCalls(),
    terminal: terminalEvent(environment.page.events, captureId),
  };
};

const assertSingleFault = async (
  engine: EngineId,
  label: string,
  fault: FaultKind,
  index: number
): Promise<void> => {
  const environment = createEnvironment({
    engine,
    fault,
    faultIndex: index,
  });
  try {
    const run = await runOnce(environment);
    const expected = expectedOutcome(engine, label, fault);
    const fallback = expected === "done";
    const expectedEndCalls = fallback ? 2 : 1;
    const failedBeforeBegin =
      label === "page.beginCapture" &&
      (fault === "error" || fault === "disconnect");
    const expectedBeginCalls = beginCallsFor(fallback, failedBeforeBegin);

    expect({
      engine,
      fault,
      failure: failureKindOf(run.terminal),
      label,
    }).toStrictEqual({ engine, fault, failure: expected, label });
    expect({
      beginCalls: run.beginCalls,
      endCalls: run.endCalls,
      portDead: environment.page.dead(),
    }).toStrictEqual({
      beginCalls: expectedBeginCalls,
      endCalls: expectedEndCalls,
      portDead: fault === "disconnect",
    });
    expect(environment.page.hidden()).toBeFalsy();
    expect({
      staleEnds: environment.page.staleEnds(),
      scrollY: environment.page.scrollY(),
    }).toStrictEqual({ staleEnds: 0, scrollY: 0 });
    expectLateAcquisitionCleanup(environment, label, fault);
    expectSettledResources(environment);
    await expectPacerAlive(environment);
  } finally {
    await environment.dispose();
  }
};

const assertStaleRestore = async (
  engine: EngineId,
  label: string,
  index: number
): Promise<void> => {
  const environment = createEnvironment({
    engine,
    fault: "stale",
    faultIndex: index,
  });
  try {
    const first = await runOnce(environment);
    expect({
      beginCalls: first.beginCalls,
      endCalls: first.endCalls,
      terminal: failureKindOf(first.terminal),
    }).toStrictEqual({ beginCalls: 1, endCalls: 1, terminal: "cancelled" });

    const began = Promise.withResolvers<envelope.CaptureId>();
    environment.page.onBegin((captureId) => {
      began.resolve(captureId);
    });
    const next = await environment.start();
    await began.promise;
    const staleResult = environment.page.applyPendingStale();
    await environment.coordinator.whenSettled(next);

    const nextTerminal = terminalEvent(environment.page.events, next);
    expect({
      beginCalls: environment.page.beginCalls(),
      endCalls: environment.page.endCalls(),
      next: failureKindOf(nextTerminal),
      stale: staleResult,
      staleEnds: environment.page.staleEnds(),
    }).toStrictEqual({
      beginCalls: 2,
      endCalls: 2,
      next: "done",
      stale: "stale",
      staleEnds: 1,
    });
    expect({
      hidden: environment.page.hidden(),
      scrollY: environment.page.scrollY(),
    }).toStrictEqual({ hidden: false, scrollY: 0 });
    expectSettledResources(environment);
    await expectPacerAlive(environment);
  } finally {
    await environment.dispose();
  }
};

interface EngineCase {
  readonly fault: FaultKind;
  readonly index: number;
  readonly label: string;
}

const casesFor = (labels: readonly string[]): EngineCase[] =>
  labels.flatMap((label, index) =>
    FAULTS.map((fault) => ({ fault, index, label }))
  );

const runEngineSweep = async (engine: EngineId): Promise<number> => {
  const baseline = createEnvironment({ baseline: true, engine });
  const { labels } = baseline.gates;
  const baselineRun = await runOnce(baseline);
  const baselineTerminal = failureKindOf(baselineRun.terminal);
  await baseline.dispose();
  expect({
    beginCalls: baselineRun.beginCalls,
    labels: labels.length > 0,
    terminal: baselineTerminal,
  }).toStrictEqual({
    beginCalls: 1,
    labels: true,
    terminal: "done",
  });

  const cases = casesFor(labels);
  await iterate(
    0,
    async (index: number) => {
      if (index >= cases.length) {
        return { done: true, value: undefined };
      }
      const testCase = cases[index];
      if (testCase === undefined) {
        return { done: true, value: undefined };
      }
      await (testCase.fault === "stale"
        ? assertStaleRestore(engine, testCase.label, testCase.index)
        : assertSingleFault(
            engine,
            testCase.label,
            testCase.fault,
            testCase.index
          ));
      return { done: false, next: index + 1 };
    },
    new AbortController().signal
  );
  return cases.length;
};

describe("capture/cancellation fault sweep [I13] [I21] [I22]", () => {
  it("visible: every await point survives all five faults", async () => {
    const cases = await runEngineSweep("visible");
    expect(cases).toBeGreaterThan(0);
  }, 30_000);

  it("stitch: every await point survives all five faults", async () => {
    const cases = await runEngineSweep("stitch");
    expect(cases).toBeGreaterThan(0);
  }, 60_000);

  it("firefox-rect: every await point survives all five faults", async () => {
    const cases = await runEngineSweep("firefox-rect");
    expect(cases).toBeGreaterThan(0);
  }, 60_000);
});
