import { describe, expect, it } from "vitest";

import type {
  Coordinator,
  CoordinatorSession,
} from "../../src/capture/coordinator";
import { createCoordinator } from "../../src/capture/coordinator";
import type { EnginePageMetrics } from "../../src/capture/engines/types";
import { FailureError } from "../../src/core/failure";
import { MAX_CANVAS_AREA, MAX_CANVAS_DIM } from "../../src/core/geometry";
import { Scope } from "../../src/core/scope";
import type { ActionStatus } from "../../src/platform/action-status";
import type { Capabilities } from "../../src/platform/capabilities";
import type {
  ClipboardDeps,
  ClipboardTarget,
} from "../../src/platform/clipboard";
import type {
  DownloadManager,
  SaveOutcome,
  SaveTarget,
} from "../../src/platform/downloads";
import { SaveFailedError, isSaveFailed } from "../../src/platform/downloads";
import * as pixelBackend from "../../src/platform/pixels";
import type { RawChannel } from "../../src/protocol/bytes";
import * as envelope from "../../src/protocol/envelope";
import type {
  PageOpKind,
  PageOpRequest,
  PageOpResponse,
  PageOpResultByKind,
  PopupEvent,
  SessionEvent,
} from "../../src/protocol/ops";

const TAB_ID = 3;
const WINDOW_ID = 1;
const CAPTURE_WIDTH = 40;
const CAPTURE_HEIGHT = 20;
const noop = (): void => {
  // Intentionally empty: this fake has nothing to do.
};
const VISIBLE_JOB = { action: "save", mode: "visible" } as const;
const COPY_JOB = { action: "copy", mode: "visible" } as const;

const CAPABILITIES: Capabilities = {
  browser: "chrome",
  clipboard: "sw-navigator",
  downloads: "offscreen",
  encoders: { jpeg: true, webp: true },
  limits: {
    maxCanvasArea: MAX_CANVAS_AREA,
    maxCanvasDim: MAX_CANVAS_DIM,
    maxRectChunkDevicePx: 8192,
  },
  rectCapture: false,
};

const METRICS: EnginePageMetrics = {
  contentOffsetXCss: 0,
  dpr: 1,
  pageHeightCss: CAPTURE_HEIGHT,
  pageWidthCss: CAPTURE_WIDTH,
  rtl: false,
  scrollbarWidthCss: 0,
  scrollX: 0,
  scrollY: 0,
  viewportHeightCss: CAPTURE_HEIGHT,
  viewportWidthCss: CAPTURE_WIDTH,
};

const solidBlob = (width: number, height: number): Blob => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let offset = 0; offset < data.length; offset += 4) {
    data[offset] = 20;
    data[offset + 1] = 40;
    data[offset + 2] = 60;
    data[offset + 3] = 255;
  }
  return pixelBackend.createRgbaFrameBlob({ data, height, width });
};

const waitFor = async (
  condition: () => boolean,
  label: string,
  attempts = 500
): Promise<void> => {
  if (condition()) {
    return;
  }
  if (attempts <= 0) {
    throw new Error(`Timed out waiting for ${label}`);
  }
  const delay = Promise.withResolvers<undefined>();
  setTimeout(() => {
    delay.resolve(undefined);
  }, 1);
  await delay.promise;
  await waitFor(condition, label, attempts - 1);
};

interface FakeSessionOptions {
  readonly tabId?: number;
  readonly metrics?: EnginePageMetrics;
  readonly hudBandDev?: number;
  readonly onOp?: (
    op: PageOpRequest
  ) => Promise<PageOpResponse> | PageOpResponse | undefined;
}

interface FakeSession {
  readonly session: CoordinatorSession;
  readonly events: SessionEvent[];
  readonly ops: PageOpRequest[];
  readonly hidden: () => boolean;
  readonly scrollY: () => number;
  readonly current: () => envelope.CaptureId | undefined;
  readonly endCalls: () => number;
  readonly closed: () => boolean;
}

const staleError = (op: PageOpRequest): envelope.ProtocolError =>
  new envelope.ProtocolError("stale", `${op.kind} belongs to a stale capture`);

const createFakeSession = (options: FakeSessionOptions = {}): FakeSession => {
  const tabId = options.tabId ?? TAB_ID;
  const nonce: envelope.DocumentNonce = envelope.createDocumentNonce();
  const metrics = options.metrics ?? METRICS;
  const hudBandDev = options.hudBandDev ?? 0;
  const scope = new Scope({ label: "fake-session" });
  const events: SessionEvent[] = [];
  const ops: PageOpRequest[] = [];
  let current: envelope.CaptureId | undefined;
  let lastEnded: envelope.CaptureId | undefined;
  let hidden = false;
  let scrollY = 0;
  let endCalls = 0;
  let closed = false;

  const requireCurrent = (op: PageOpRequest): envelope.CaptureId => {
    if (current === undefined || current !== op.captureId) {
      throw staleError(op);
    }
    return current;
  };

  const handle = (op: PageOpRequest): PageOpResponse => {
    switch (op.kind) {
      case "beginCapture": {
        current = op.captureId;
        lastEnded = undefined;
        hidden = false;
        return { started: true };
      }
      case "endCapture": {
        endCalls += 1;
        if (current === op.captureId) {
          current = undefined;
          lastEnded = op.captureId;
          hidden = false;
          scrollY = 0;
          return { ended: true };
        }
        if (lastEnded === op.captureId) {
          return { ended: true };
        }
        throw staleError(op);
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
        throw new envelope.ProtocolError("invalid", "Unsupported test page op");
      }
    }
  };

  const callPageOp = async <Kind extends PageOpKind>(
    op: Extract<PageOpRequest, { kind: Kind }>,
    signal?: AbortSignal
  ): Promise<PageOpResultByKind[Kind]> => {
    ops.push(op);
    if (closed) {
      throw new envelope.ProtocolError(
        "disconnected",
        "The fake session is closed"
      );
    }
    if (signal?.aborted === true) {
      throw new envelope.ProtocolError("aborted", "The page op was aborted");
    }
    const custom = options.onOp?.(op);
    if (custom !== undefined) {
      return (await custom) as PageOpResultByKind[Kind];
    }
    return handle(op) as PageOpResultByKind[Kind];
  };

  const session: CoordinatorSession = {
    callPageOp,
    close: async () => {
      closed = true;
      await scope.close();
    },
    get connected() {
      return !closed;
    },
    nonce,
    onCommand: () => noop,
    onRaw: () => noop,
    scope,
    sendEvent: (event) => {
      if (closed) {
        throw new envelope.ProtocolError(
          "disconnected",
          "The fake session is closed"
        );
      }
      events.push(event);
    },
    sendRaw: noop,
    tabId,
  };

  return {
    closed: () => closed,
    current: () => current,
    endCalls: () => endCalls,
    events,
    hidden: () => hidden,
    ops,
    scrollY: () => scrollY,
    session,
  };
};

interface SaveCall {
  readonly filename: string;
  readonly mime: string;
  readonly size: number;
  readonly target: SaveTarget;
}

interface FakeDownloads {
  readonly calls: SaveCall[];
  readonly manager: DownloadManager;
}

const createFakeDownloads = (): FakeDownloads => {
  const calls: SaveCall[] = [];
  const manager: DownloadManager = {
    dispose: noop,
    handleDownloadChanged: noop,
    saveBlob: (blob, filename, target): Promise<SaveOutcome> => {
      calls.push({ filename, mime: blob.type, size: blob.size, target });
      if (target.kind === "page") {
        void Promise.resolve(
          target.announce({
            captureId: target.captureId,
            filename,
            mime: blob.type.length > 0 ? blob.type : "image/png",
            sizeBytes: blob.size,
            transferId: `transfer-${calls.length}`,
          })
        ).catch(() => null);
      }
      return Promise.resolve({ downloadId: calls.length, ok: true });
    },
  };
  return { calls, manager };
};

class FakeClipboardItem {
  readonly data: Readonly<Record<string, Blob | Promise<Blob>>>;

  constructor(data: Readonly<Record<string, Blob | Promise<Blob>>>) {
    this.data = data;
  }
}

interface FakeClipboard {
  readonly deps: ClipboardDeps;
  readonly writes: Blob[];
  readonly writeStarted: Promise<void>;
  readonly resolveWrite: () => void;
  readonly rejectWrite: (error: Error) => void;
}

const createFakeClipboard = (
  behavior: "ok" | "blocked" | "hold"
): FakeClipboard => {
  const writes: Blob[] = [];
  const started = Promise.withResolvers<undefined>();
  const held = Promise.withResolvers<undefined>();
  let writeCount = 0;

  const deps: ClipboardDeps = {
    clipboardItem: FakeClipboardItem,
    navigatorClipboard: {
      write: async (items) => {
        writeCount += 1;
        const first = items[0] as
          | { readonly data: Readonly<Record<string, Blob | Promise<Blob>>> }
          | undefined;
        const value = first?.data["image/png"];
        if (value === undefined) {
          throw new Error("The fake clipboard received no image/png item");
        }
        writes.push(await value);
        if (writeCount === 1) {
          started.resolve(undefined);
        }
        if (behavior === "blocked") {
          throw new Error("Clipboard denied");
        }
        if (behavior === "hold") {
          await held.promise;
        }
      },
    },
  };

  return {
    deps,
    rejectWrite: (error) => {
      held.reject(error);
    },
    resolveWrite: () => {
      held.resolve(undefined);
    },
    writeStarted: started.promise,
    writes,
  };
};

interface FakeActionStatus extends ActionStatus {
  readonly clears: () => number;
}

const createActionStatus = (): FakeActionStatus => {
  let clears = 0;
  return {
    clear: () => {
      clears += 1;
    },
    clears: () => clears,
    flag: noop,
    progress: noop,
  };
};

interface DeferredCapture {
  readonly capture: (
    tabId: number,
    windowId: number,
    signal: AbortSignal
  ) => Promise<Blob>;
  readonly started: Promise<void>;
  readonly resolve: (blob: Blob) => void;
}

const createDeferredCapture = (): DeferredCapture => {
  const deferred = Promise.withResolvers<Blob>();
  const started = Promise.withResolvers<undefined>();
  return {
    capture: async (_tabId, _windowId, signal) => {
      started.resolve(undefined);
      signal.throwIfAborted();
      const aborted = Promise.withResolvers<Blob>();
      const onAbort = (): void => {
        aborted.reject(
          signal.reason instanceof Error
            ? signal.reason
            : new Error("The capture was aborted")
        );
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        return await Promise.race([deferred.promise, aborted.promise]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
    resolve: (blob) => {
      deferred.resolve(blob);
    },
    started: started.promise,
  };
};

interface Harness {
  readonly coordinator: Coordinator;
  readonly pixels: pixelBackend.MemoryPixelBackend;
  readonly downloads: FakeDownloads;
  readonly actionStatus: FakeActionStatus;
}

const createHarness = (
  overrides: Partial<Parameters<typeof createCoordinator>[0]> = {}
): Harness => {
  const pixels = pixelBackend.createMemoryPixelBackend();
  const downloads = createFakeDownloads();
  const actionStatus = createActionStatus();
  const coordinator = createCoordinator({
    actionStatus,
    capabilities: CAPABILITIES,
    downloads: downloads.manager,
    pixels,
    progressIntervalMs: 60_000,
    ...overrides,
  });
  return { actionStatus, coordinator, downloads, pixels };
};

const terminalEvent = (
  session: FakeSession,
  captureId: envelope.CaptureId
): SessionEvent | undefined =>
  session.events.find(
    (event) =>
      (event.kind === "done" || event.kind === "failed") &&
      event.captureId === captureId
  );

const failureKind = (
  session: FakeSession,
  captureId: envelope.CaptureId
): string | undefined => {
  const event = terminalEvent(session, captureId);
  if (event?.kind === "failed") {
    return event.failure.kind;
  }
  return event?.kind;
};

const portStub: RawChannel = {
  onRaw: () => noop,
  sendRaw: noop,
};

describe("capture/coordinator", () => {
  it("[I13] cancels before the delivery commit and restores the page once", async () => {
    const harness = createHarness();
    const page = createFakeSession();
    const capture = createDeferredCapture();
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      capabilities: CAPABILITIES,
      captureViewport: capture.capture,
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const { captureId } = await coordinator.start(page.session, VISIBLE_JOB, {
      windowId: WINDOW_ID,
    });
    await capture.started;
    await waitFor(() => page.hidden(), "the page to hide");

    await expect(coordinator.cancel(captureId)).resolves.toBeTruthy();
    capture.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT));
    await coordinator.whenSettled(captureId);

    expect({
      clears: harness.actionStatus.clears() > 0,
      downloads: harness.downloads.calls.length,
      endCalls: page.endCalls(),
      failure: failureKind(page, captureId),
      hidden: page.hidden(),
      scrollY: page.scrollY(),
    }).toStrictEqual({
      clears: true,
      downloads: 0,
      endCalls: 1,
      failure: "cancelled",
      hidden: false,
      scrollY: 0,
    });
    await coordinator.dispose();
    await page.session.close();
  });

  it("[I21] rejects a second start on the same tab with busy and leaves the run untouched", async () => {
    const harness = createHarness();
    const page = createFakeSession();
    const capture = createDeferredCapture();
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      capabilities: CAPABILITIES,
      captureViewport: capture.capture,
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const first = await coordinator.start(page.session, VISIBLE_JOB, {
      windowId: WINDOW_ID,
    });
    await capture.started;
    const opCount = page.ops.length;

    let busy: unknown;
    try {
      await coordinator.start(page.session, VISIBLE_JOB, {
        windowId: WINDOW_ID,
      });
    } catch (error) {
      busy = error;
    }

    expect(busy).toBeInstanceOf(FailureError);
    expect((busy as FailureError).failure).toStrictEqual({ kind: "busy" });
    expect(page.ops).toHaveLength(opCount);
    expect(page.current()).toBe(first.captureId);

    capture.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT));
    await coordinator.whenSettled(first.captureId);

    expect({
      downloads: harness.downloads.calls.length,
      terminal: failureKind(page, first.captureId),
    }).toStrictEqual({ downloads: 1, terminal: "done" });
    await coordinator.dispose();
    await page.session.close();
  });

  it("[I21] captures two different tabs concurrently and independently", async () => {
    const harness = createHarness();
    const firstPage = createFakeSession({ tabId: 4 });
    const secondPage = createFakeSession({ tabId: 5 });
    const firstCapture = createDeferredCapture();
    const secondCapture = createDeferredCapture();
    let tab = 0;

    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      capabilities: CAPABILITIES,
      captureViewport: (tabId, windowId, signal) => {
        const capture = tab === 0 ? firstCapture : secondCapture;
        tab += 1;
        return capture.capture(tabId, windowId, signal);
      },
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const first = await coordinator.start(firstPage.session, VISIBLE_JOB, {
      windowId: WINDOW_ID,
    });
    const second = await coordinator.start(secondPage.session, VISIBLE_JOB, {
      windowId: WINDOW_ID,
    });

    await Promise.all([firstCapture.started, secondCapture.started]);
    expect(firstPage.current()).toBe(first.captureId);
    expect(secondPage.current()).toBe(second.captureId);

    firstCapture.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT));
    secondCapture.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT));
    await Promise.all([
      coordinator.whenSettled(first.captureId),
      coordinator.whenSettled(second.captureId),
    ]);

    expect(failureKind(firstPage, first.captureId)).toBe("done");
    expect(failureKind(secondPage, second.captureId)).toBe("done");
    expect(harness.downloads.calls).toHaveLength(2);
    await coordinator.dispose();
    await Promise.all([firstPage.session.close(), secondPage.session.close()]);
  });

  it("[I22] lets a copy finish after a post-commit cancel without failing delivery", async () => {
    const harness = createHarness();
    const page = createFakeSession();
    const clipboard = createFakeClipboard("hold");
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      capabilities: CAPABILITIES,
      captureViewport: () =>
        Promise.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT)),
      clipboardDeps: clipboard.deps,
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const { captureId } = await coordinator.start(page.session, COPY_JOB, {
      windowId: WINDOW_ID,
    });
    await clipboard.writeStarted;
    await expect(coordinator.cancel(captureId)).resolves.toBeTruthy();
    clipboard.resolveWrite();
    await coordinator.whenSettled(captureId);

    expect(clipboard.writes).toHaveLength(1);
    expect(failureKind(page, captureId)).toBeUndefined();
    expect(coordinator.touchHold(captureId)).toBeFalsy();
    await expect(coordinator.saveRecovered(captureId)).resolves.toStrictEqual({
      status: "gone",
    });
    await coordinator.dispose();
    await page.session.close();
  });

  it("[I22] releases a blocked copy lease after a post-commit cancel", async () => {
    const harness = createHarness();
    const page = createFakeSession();
    const clipboard = createFakeClipboard("hold");
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      capabilities: CAPABILITIES,
      captureViewport: () =>
        Promise.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT)),
      clipboardDeps: clipboard.deps,
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const { captureId } = await coordinator.start(page.session, COPY_JOB, {
      windowId: WINDOW_ID,
    });
    await clipboard.writeStarted;
    await coordinator.cancel(captureId);
    clipboard.rejectWrite(new Error("Clipboard denied"));
    await coordinator.whenSettled(captureId);

    expect(failureKind(page, captureId)).toBeUndefined();
    expect(coordinator.touchHold(captureId)).toBeFalsy();
    await expect(coordinator.saveRecovered(captureId)).resolves.toStrictEqual({
      status: "gone",
    });
    await coordinator.dispose();
    await page.session.close();
  });

  it("[I21] ignores stale capture ids for cancel and recovery", async () => {
    const harness = createHarness();
    const missing = envelope.asCaptureId("capture-long-gone");
    const target: ClipboardTarget = {
      announce: () => ({ ok: true }),
      captureId: missing,
      port: portStub,
    };

    await expect(harness.coordinator.cancel(missing)).resolves.toBeFalsy();
    await expect(
      harness.coordinator.saveRecovered(missing)
    ).resolves.toStrictEqual({ status: "gone" });
    await expect(
      harness.coordinator.copyRecovered(missing, target)
    ).resolves.toStrictEqual({ status: "gone" });
    await expect(
      harness.coordinator.dismissRecovery(missing)
    ).resolves.toBeFalsy();
    expect(harness.coordinator.touchHold(missing)).toBeFalsy();
    await harness.coordinator.dispose();
  });

  it("[I13] aborts a run whose tab loses activation in the same window", async () => {
    const harness = createHarness();
    const page = createFakeSession();
    const capture = createDeferredCapture();
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      capabilities: CAPABILITIES,
      captureViewport: capture.capture,
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const { captureId } = await coordinator.start(page.session, VISIBLE_JOB, {
      windowId: WINDOW_ID,
    });
    await capture.started;
    await coordinator.onTabActivated({ tabId: 9, windowId: WINDOW_ID });
    await coordinator.whenSettled(captureId);

    expect({
      endCalls: page.endCalls(),
      failure: failureKind(page, captureId),
      hidden: page.hidden(),
    }).toStrictEqual({
      endCalls: 1,
      failure: "tab-changed",
      hidden: false,
    });
    await coordinator.dispose();
    await page.session.close();
  });

  it("[I13] does not abort a run when another window activates a tab", async () => {
    const harness = createHarness();
    const page = createFakeSession();
    const capture = createDeferredCapture();
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      capabilities: CAPABILITIES,
      captureViewport: capture.capture,
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const { captureId } = await coordinator.start(page.session, VISIBLE_JOB, {
      windowId: WINDOW_ID,
    });
    await capture.started;
    await coordinator.onTabActivated({ tabId: 9, windowId: 2 });
    capture.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT));
    await coordinator.whenSettled(captureId);

    expect(failureKind(page, captureId)).toBe("done");
    await coordinator.dispose();
    await page.session.close();
  });

  it("[I13] aborts an active run and releases leases on tab removal", async () => {
    const harness = createHarness();
    const page = createFakeSession();
    const capture = createDeferredCapture();
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      capabilities: CAPABILITIES,
      captureViewport: capture.capture,
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const { captureId } = await coordinator.start(page.session, VISIBLE_JOB, {
      windowId: WINDOW_ID,
    });
    await capture.started;
    await coordinator.onTabRemoved(TAB_ID);
    await coordinator.whenSettled(captureId);

    expect({
      endCalls: page.endCalls(),
      failure: failureKind(page, captureId),
      hidden: page.hidden(),
    }).toStrictEqual({
      endCalls: 1,
      failure: "tab-changed",
      hidden: false,
    });

    const blocked = createFakeClipboard("blocked");
    const leasePage = createFakeSession({ tabId: 12 });
    const leaseCoordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      capabilities: CAPABILITIES,
      captureViewport: () =>
        Promise.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT)),
      clipboardDeps: blocked.deps,
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });
    const lease = await leaseCoordinator.start(leasePage.session, COPY_JOB, {
      windowId: WINDOW_ID,
    });
    await leaseCoordinator.whenSettled(lease.captureId);
    expect(leaseCoordinator.touchHold(lease.captureId)).toBeTruthy();
    await leaseCoordinator.onTabRemoved(12);
    expect(leaseCoordinator.touchHold(lease.captureId)).toBeFalsy();
    await expect(
      leaseCoordinator.saveRecovered(lease.captureId)
    ).resolves.toStrictEqual({ status: "gone" });

    await coordinator.dispose();
    await leaseCoordinator.dispose();
    await page.session.close();
    await leasePage.session.close();
  });

  it("[I13] aborts the bound run and closes the session on disconnect", async () => {
    const harness = createHarness();
    const page = createFakeSession();
    const capture = createDeferredCapture();
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      capabilities: CAPABILITIES,
      captureViewport: capture.capture,
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const { captureId } = await coordinator.start(page.session, VISIBLE_JOB, {
      windowId: WINDOW_ID,
    });
    await capture.started;
    await coordinator.onSessionDisconnected(TAB_ID, page.session.nonce);
    await coordinator.whenSettled(captureId);

    expect({
      endCalls: page.endCalls(),
      scopeAborted: page.session.scope.signal.aborted,
    }).toStrictEqual({ endCalls: 1, scopeAborted: true });
    expect(page.hidden()).toBeFalsy();
    await coordinator.dispose();
    await page.session.close();
  });

  it("[I22] saves a recovered clipboard lease without recapturing", async () => {
    const harness = createHarness();
    const page = createFakeSession();
    const clipboard = createFakeClipboard("blocked");
    let captures = 0;
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      capabilities: CAPABILITIES,
      captureViewport: () => {
        captures += 1;
        return Promise.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT));
      },
      clipboardDeps: clipboard.deps,
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const { captureId } = await coordinator.start(page.session, COPY_JOB, {
      windowId: WINDOW_ID,
    });
    await coordinator.whenSettled(captureId);

    const failed = terminalEvent(page, captureId);
    expect({
      failureKind: failed?.kind === "failed" ? failed.failure.kind : undefined,
      kind: failed?.kind,
      recoverable: failed?.kind === "failed" ? failed.recoverable : undefined,
      touchHold: coordinator.touchHold(captureId),
    }).toStrictEqual({
      failureKind: "clipboard-blocked",
      kind: "failed",
      recoverable: true,
      touchHold: true,
    });

    await expect(coordinator.saveRecovered(captureId)).resolves.toMatchObject({
      status: "done",
    });

    expect({
      captures,
      downloads: harness.downloads.calls.length,
      hold: coordinator.touchHold(captureId),
    }).toStrictEqual({ captures: 1, downloads: 1, hold: false });
    await expect(coordinator.saveRecovered(captureId)).resolves.toStrictEqual({
      status: "gone",
    });
    await coordinator.dispose();
    await page.session.close();
  });

  it("[I22] retries a blocked page copy through copyRecovered", async () => {
    const harness = createHarness();
    const page = createFakeSession();
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      announceClipboard: () => ({
        kind: "blocked",
        ok: false,
        reason: "no activation",
      }),
      capabilities: { ...CAPABILITIES, clipboard: "page-promise" },
      captureViewport: () =>
        Promise.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT)),
      clipboardDeps: {
        byteSender: {
          send: () => Promise.resolve(),
        },
      },
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const { captureId } = await coordinator.start(page.session, COPY_JOB, {
      delivery: "page-promise",
      windowId: WINDOW_ID,
    });
    await coordinator.whenSettled(captureId);
    expect(coordinator.touchHold(captureId)).toBeTruthy();

    const retry: ClipboardTarget = {
      announce: () => ({ ok: true }),
      captureId,
      port: portStub,
    };
    const recovered = await coordinator.copyRecovered(captureId, retry);

    expect({
      recovered: recovered.status,
      touchHold: coordinator.touchHold(captureId),
    }).toStrictEqual({ recovered: "done", touchHold: false });
    await coordinator.dispose();
    await page.session.close();
  });

  it("[I22] emits done when a recovered copy writes successfully", async () => {
    const harness = createHarness();
    const page = createFakeSession();
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      announceClipboard: () => ({
        kind: "blocked",
        ok: false,
        reason: "no activation",
      }),
      capabilities: { ...CAPABILITIES, clipboard: "page-promise" },
      captureViewport: () =>
        Promise.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT)),
      clipboardDeps: {
        byteSender: {
          send: () => Promise.resolve(),
        },
      },
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const { captureId } = await coordinator.start(page.session, COPY_JOB, {
      delivery: "page-promise",
      windowId: WINDOW_ID,
    });
    await coordinator.whenSettled(captureId);
    const terminal = (): SessionEvent | undefined =>
      page.events.findLast(
        (event) =>
          (event.kind === "done" || event.kind === "failed") &&
          event.captureId === captureId
      );

    expect(terminal()?.kind).toBe("failed");

    const retry: ClipboardTarget = {
      announce: () => ({ ok: true }),
      captureId,
      port: portStub,
    };
    await expect(
      coordinator.copyRecovered(captureId, retry)
    ).resolves.toMatchObject({ status: "done" });

    expect({
      terminal: terminal()?.kind,
      touchHold: coordinator.touchHold(captureId),
    }).toStrictEqual({ terminal: "done", touchHold: false });
    await coordinator.dispose();
    await page.session.close();
  });

  it("[I22] keeps a failed recovered copy recoverable and copyable", async () => {
    const harness = createHarness();
    const page = createFakeSession();
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      announceClipboard: () => ({
        kind: "blocked",
        ok: false,
        reason: "no activation",
      }),
      capabilities: { ...CAPABILITIES, clipboard: "page-promise" },
      captureViewport: () =>
        Promise.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT)),
      clipboardDeps: {
        byteSender: {
          send: () => Promise.resolve(),
        },
      },
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const { captureId } = await coordinator.start(page.session, COPY_JOB, {
      delivery: "page-promise",
      windowId: WINDOW_ID,
    });
    await coordinator.whenSettled(captureId);

    const retry: ClipboardTarget = {
      announce: () => ({
        kind: "blocked",
        ok: false,
        reason: "still no activation",
      }),
      captureId,
      port: portStub,
    };
    await expect(
      coordinator.copyRecovered(captureId, retry)
    ).resolves.toMatchObject({ status: "failed" });

    const terminal = page.events.findLast(
      (event) =>
        (event.kind === "done" || event.kind === "failed") &&
        event.captureId === captureId
    );
    expect(terminal).toMatchObject({
      canRetryCopy: true,
      failure: { kind: "clipboard-blocked" },
      kind: "failed",
      recoverable: true,
    });
    expect(coordinator.touchHold(captureId)).toBeTruthy();
    await coordinator.dispose();
    await page.session.close();
  });

  it("[I22] keeps a save failure recoverable and recognizable", async () => {
    const harness = createHarness();
    const page = createFakeSession();
    const failingDownloads: DownloadManager = {
      dispose: noop,
      handleDownloadChanged: noop,
      saveBlob: () =>
        Promise.resolve({
          failure: {
            cause: new SaveFailedError("downloads.download rejected"),
            kind: "unknown",
          },
          ok: false,
        }),
    };
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      capabilities: CAPABILITIES,
      captureViewport: () =>
        Promise.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT)),
      downloads: failingDownloads,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const { captureId } = await coordinator.start(page.session, VISIBLE_JOB, {
      windowId: WINDOW_ID,
    });
    await coordinator.whenSettled(captureId);

    const terminal = (): SessionEvent | undefined =>
      page.events.findLast(
        (event) =>
          (event.kind === "done" || event.kind === "failed") &&
          event.captureId === captureId
      );
    const initial = terminal();
    expect(initial).toMatchObject({
      canRetryCopy: false,
      kind: "failed",
      recoverable: true,
    });
    if (initial?.kind !== "failed") {
      throw new Error("expected a failed save event");
    }
    expect(isSaveFailed(initial.failure)).toBeTruthy();

    await expect(coordinator.saveRecovered(captureId)).resolves.toMatchObject({
      status: "failed",
    });
    const retried = terminal();
    expect(retried).toMatchObject({
      canRetryCopy: false,
      kind: "failed",
      recoverable: true,
    });
    if (retried?.kind !== "failed") {
      throw new Error("expected a failed save retry event");
    }
    expect({
      saveFailed: isSaveFailed(retried.failure),
      touchHold: coordinator.touchHold(captureId),
    }).toStrictEqual({ saveFailed: true, touchHold: true });
    await coordinator.dispose();
    await page.session.close();
  });

  it("runs a direct page-anchor save through the popup port", async () => {
    const harness = createHarness();
    const events: PopupEvent[] = [];
    const announced: string[] = [];
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      capabilities: { ...CAPABILITIES, downloads: "page-anchor" },
      captureViewport: () =>
        Promise.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT)),
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const { captureId } = await coordinator.startDirect({
      announceSave: (request) => {
        announced.push(request.filename);
      },
      delivery: "background",
      emit: (event) => {
        events.push(event);
      },
      job: VISIBLE_JOB,
      port: portStub,
      tabId: 23,
      windowId: WINDOW_ID,
    });
    await coordinator.whenSettled(captureId);

    expect({
      announced,
      done: events.some(
        (event) => event.kind === "done" && event.captureId === captureId
      ),
    }).toStrictEqual({ announced: ["screenshot.png"], done: true });
    await coordinator.dispose();
  });

  it("runs a direct visible capture with no overlay session", async () => {
    const harness = createHarness();
    const events: PopupEvent[] = [];
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      capabilities: CAPABILITIES,
      captureViewport: () =>
        Promise.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT)),
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const { captureId } = await coordinator.startDirect({
      delivery: "background",
      emit: (event) => {
        events.push(event);
      },
      job: VISIBLE_JOB,
      tabId: 21,
      windowId: WINDOW_ID,
    });
    await coordinator.whenSettled(captureId);

    const done = events.find(
      (event) => event.kind === "done" && event.captureId === captureId
    );
    expect(done?.kind).toBe("done");
    expect(
      events.some(
        (event) => event.kind === "progress" && event.captureId === captureId
      )
    ).toBeTruthy();
    expect(
      events.some(
        (event) =>
          event.kind === "progress" &&
          event.captureId === captureId &&
          event.phase === "delivering"
      )
    ).toBeTruthy();
    expect(harness.downloads.calls).toHaveLength(1);
    await coordinator.dispose();
  });

  it("runs a direct page-promise copy through the popup port", async () => {
    const harness = createHarness();
    const events: PopupEvent[] = [];
    const announced: string[] = [];
    const coordinator = createCoordinator({
      actionStatus: harness.actionStatus,
      capabilities: { ...CAPABILITIES, clipboard: "page-promise" },
      captureViewport: () =>
        Promise.resolve(solidBlob(CAPTURE_WIDTH, CAPTURE_HEIGHT)),
      clipboardDeps: {
        byteSender: {
          send: () => Promise.resolve(),
        },
      },
      downloads: harness.downloads.manager,
      pixels: harness.pixels,
      progressIntervalMs: 60_000,
    });

    const { captureId } = await coordinator.startDirect({
      announceClipboard: (request) => {
        announced.push(request.transferId);
        return { ok: true };
      },
      delivery: "page-promise",
      emit: (event) => {
        events.push(event);
      },
      job: COPY_JOB,
      port: portStub,
      tabId: 22,
      windowId: WINDOW_ID,
    });
    await coordinator.whenSettled(captureId);

    const done = events.find(
      (event) => event.kind === "done" && event.captureId === captureId
    );
    expect({
      announced: announced.length,
      done: done?.kind,
      failed: events.some(
        (event) => event.kind === "failed" && event.captureId === captureId
      ),
    }).toStrictEqual({ announced: 1, done: "done", failed: false });
    await coordinator.dispose();
  });
});
