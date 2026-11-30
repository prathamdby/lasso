/**
 * Capture orchestration: `CaptureId` lifecycle, per-tab single flight,
 * cancellation, tab and session watchers, and progress fan-out (§5, §8.8).
 *
 * A run owns one child `Scope` of its session. Every page op carries the run's
 * `CaptureId`; the coordinator additionally guarantees one `endCapture` attempt
 * per run, even when `beginCapture` never resolved, so a cancelled run cannot
 * leave the page scroll, fixed elements, or capture hiding behind (I13, I21).
 * `start` returns as soon as the run is registered.
 */

import type { Failure } from "../core/failure";
import { FailureError } from "../core/failure";
import { Scope } from "../core/scope";
import type { ActionStatus } from "../platform/action-status";
import type { Capabilities } from "../platform/capabilities";
import type {
  ClipboardDeps,
  ClipboardTarget,
  ClipboardTransferRequest,
  ClipboardWriteOutcome,
} from "../platform/clipboard";
import type {
  AnchorSaveRequest,
  DownloadManager,
  SaveTarget,
} from "../platform/downloads";
import type { PixelBackend } from "../platform/pixels";
import type { CaptureRect, PixelSize } from "../platform/tab-capture";
import {
  captureDocumentRect as platformCaptureDocumentRect,
  captureViewport as platformCaptureViewport,
} from "../platform/tab-capture";
import type { PageSession } from "../protocol/channel";
import type { CaptureId, DocumentNonce } from "../protocol/envelope";
import { ProtocolError, createCaptureId } from "../protocol/envelope";
import type {
  CaptureDelivery,
  CaptureFormat,
  CaptureJob,
  DeliverySummary as WireDeliverySummary,
  PageOpKind,
  PageOpRequest,
  PageOpResultByKind,
  PopupDirectDelivery,
  PopupEvent,
  SessionEvent,
} from "../protocol/ops";
import * as delivery from "./delivery";
import type { EnginePageSession, EngineProgress } from "./engines/types";
import { enginesFor, runWithFallback } from "./select";

export const DEFAULT_PROGRESS_INTERVAL_MS = 1000;
/** Safari page-anchor downloads can stream a large PNG well past 15 s. */
export const ANCHOR_SAVE_TIMEOUT_MS = 120_000;

const BACKGROUND_SAVE_TARGET: SaveTarget = { kind: "background" };

/**
 * The subset of a background `PageSession` the coordinator drives. It is the
 * full `PageSession` by default; the alias gives tests and future transports a
 * named seam without leaking protocol envelopes into callers.
 */
export type CoordinatorSession = PageSession;

/** The raw side of a session or popup port, without importing protocol bytes. */
export type CoordinatorPort = Pick<PageSession, "onRaw" | "sendRaw">;

export interface StartOptions {
  readonly delivery?: CaptureDelivery;
  readonly format?: CaptureFormat;
  /**
   * The window the tab is active in, for `onTabActivated`. A `PageSession`
   * carries only its tab id; the entrypoint knows the window and passes it.
   */
  readonly windowId?: number;
}

export interface StartResult {
  readonly captureId: CaptureId;
}

/**
 * A capture that runs without an overlay session (§8.9). The popup supplies the
 * event sink and, for click-armed copy or Safari Save, its raw port plus the
 * announcement callbacks that arm the receiving document.
 */
export interface DirectCaptureRequest {
  readonly tabId: number;
  readonly windowId: number;
  readonly job: CaptureJob;
  readonly delivery: PopupDirectDelivery;
  readonly emit: (event: PopupEvent) => void;
  readonly format?: CaptureFormat;
  readonly port?: CoordinatorPort;
  readonly announceClipboard?: (
    request: ClipboardTransferRequest
  ) => ClipboardWriteOutcome | Promise<ClipboardWriteOutcome>;
  readonly announceSave?: (request: AnchorSaveRequest) => unknown;
  readonly signal?: AbortSignal;
}

export interface CoordinatorDeps {
  /** Static capabilities, or the background probe resolved once per run. */
  readonly capabilities:
    | Capabilities
    | (() => Capabilities | Promise<Capabilities>);
  readonly pixels: PixelBackend;
  readonly downloads: DownloadManager;
  readonly actionStatus?: ActionStatus;
  readonly captureViewport?: (
    tabId: number,
    windowId: number,
    signal: AbortSignal
  ) => Promise<Blob>;
  readonly captureDocumentRect?: (
    tabId: number,
    windowId: number,
    rect: CaptureRect,
    expectedSize: PixelSize,
    signal: AbortSignal
  ) => Promise<Blob>;
  readonly clipboardDeps?: ClipboardDeps;
  /**
   * Overlay click-armed copy. The entrypoint owns the wire announcement (the
   * page must learn the `transferId` before the byte channel starts), so the
   * coordinator never invents a protocol message (§5.1, §8.6).
   */
  readonly announceClipboard?: (
    session: CoordinatorSession,
    request: ClipboardTransferRequest
  ) => ClipboardWriteOutcome | Promise<ClipboardWriteOutcome>;
  readonly deliveryRegistry?: delivery.DeliveryRegistry;
  readonly leaseTtlMs?: number;
  readonly progressIntervalMs?: number;
  readonly format?: CaptureFormat;
}

export interface TabActivatedInput {
  readonly tabId: number;
  readonly windowId: number;
}

export interface Coordinator {
  readonly start: (
    session: CoordinatorSession,
    job: CaptureJob,
    options?: StartOptions
  ) => Promise<StartResult>;
  readonly startDirect: (request: DirectCaptureRequest) => Promise<StartResult>;
  readonly cancel: (captureId: CaptureId) => Promise<boolean>;
  readonly saveRecovered: (
    captureId: CaptureId,
    signal?: AbortSignal
  ) => Promise<delivery.RecoveryResult>;
  readonly copyRecovered: (
    captureId: CaptureId,
    target: ClipboardTarget,
    signal?: AbortSignal
  ) => Promise<delivery.RecoveryResult>;
  readonly dismissRecovery: (captureId: CaptureId) => Promise<boolean>;
  readonly touchHold: (captureId: CaptureId) => boolean;
  readonly onTabActivated: (input: TabActivatedInput) => Promise<void>;
  readonly onTabRemoved: (tabId: number) => Promise<void>;
  readonly onSessionDisconnected: (
    tabId: number,
    nonce: DocumentNonce
  ) => Promise<void>;
  readonly whenSettled: (captureId: CaptureId) => Promise<void>;
  readonly dispose: () => Promise<void>;
}

type RunPhase = "running" | "delivering";

type AbortFailureKind = "cancelled" | "tab-changed" | "sw-interrupted";

/**
 * Internal fields are single letters because property names survive minification
 * while local names do not. `c` capture, `t` tab, `w` window, `s` session,
 * `q` scope, `p` completion, `k` complete, `f` format, `x` phase, `a` abort,
 * `d` dismiss.
 */
interface ActiveRun {
  readonly c: CaptureId;
  readonly t: number;
  readonly w: number;
  readonly s: CoordinatorSession | undefined;
  readonly q: Scope;
  readonly p: Promise<void>;
  readonly k: () => void;
  readonly f: CaptureFormat;
  x: RunPhase;
  a: AbortFailureKind | undefined;
  d: boolean;
}

/**
 * An error lease retained for recovery. `u` reconnects the terminal recovery
 * event to the session that owns the HUD; `r`/`y` preserve the original
 * recoverable and can-retry-copy policy; `b`/`z` describe the retained bytes.
 */
interface Hold {
  readonly t: number;
  readonly n: DocumentNonce | undefined;
  readonly s: SaveTarget;
  readonly u: CoordinatorSession | undefined;
  readonly r: boolean;
  readonly y: boolean;
  readonly b: number;
  readonly z: boolean;
}

interface PageAdapter {
  readonly p: EnginePageSession;
  readonly r: () => Promise<void>;
}

interface ProgressEmitter {
  readonly p: (update: EngineProgress) => void;
  readonly c: () => void;
  readonly g: () => void;
  readonly d: (outcome: WireDeliverySummary) => void;
  readonly f: (
    failure: Failure,
    recoverable: boolean,
    canRetryCopy: boolean
  ) => void;
  readonly s: () => void;
}

/** `j` job, `m` mode, `g` page, `q` scope, `t` target builder. */
interface Plan {
  readonly j: CaptureJob;
  readonly m: CaptureDelivery;
  readonly g: EnginePageSession | undefined;
  readonly q: Scope;
  readonly t: (caps: Capabilities) => delivery.DeliveryTarget;
}

type CaptureProgressEvent =
  | {
      readonly captureId: CaptureId;
      readonly kind: "done";
      readonly outcome: WireDeliverySummary;
    }
  | {
      readonly canRetryCopy: boolean;
      readonly captureId: CaptureId;
      readonly failure: Failure;
      readonly kind: "failed";
      readonly recoverable: boolean;
    }
  | {
      readonly captureId: CaptureId;
      readonly done?: number;
      readonly kind: "progress";
      readonly phase: EngineProgress["phase"];
      readonly total?: number;
    };

const createProgressEmitter = (
  captureId: CaptureId,
  send: (event: CaptureProgressEvent) => void,
  intervalMs: number,
  stopSignal: AbortSignal,
  sendCaptured: (() => void) | undefined
): ProgressEmitter => {
  let latest: EngineProgress = { phase: "capturing" };
  let lastKey = "";
  let capturedSent = false;
  let stopped = false;

  const safeSend = (event: CaptureProgressEvent): void => {
    try {
      send(event);
    } catch (error) {
      void error;
    }
  };

  const push = (update: EngineProgress, force: boolean): void => {
    if (stopped) {
      return;
    }
    const key = `${update.phase}:${update.done ?? ""}:${update.total ?? ""}`;
    if (!force && key === lastKey) {
      return;
    }
    lastKey = key;
    safeSend({
      captureId,
      kind: "progress",
      phase: update.phase,
      ...(update.done === undefined ? {} : { done: update.done }),
      ...(update.total === undefined ? {} : { total: update.total }),
    });
  };

  const timer = setInterval(() => {
    push(latest, true);
  }, intervalMs);

  const stop = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    clearInterval(timer);
    stopSignal.removeEventListener("abort", stop);
  };

  stopSignal.addEventListener("abort", stop, { once: true });

  return {
    c: () => {
      if (capturedSent || stopped || sendCaptured === undefined) {
        return;
      }
      capturedSent = true;
      try {
        sendCaptured();
      } catch (error) {
        void error;
      }
    },
    d: (outcome) => {
      stop();
      safeSend({ captureId, kind: "done", outcome });
    },
    f: (failure, recoverable, canRetryCopy) => {
      stop();
      safeSend({
        canRetryCopy,
        captureId,
        failure,
        kind: "failed",
        recoverable,
      });
    },
    g: () => {
      latest = { phase: "delivering" };
      push(latest, true);
    },
    p: (update) => {
      latest = update;
      push(update, false);
    },
    s: stop,
  };
};

/**
 * Wraps the page session for one engine context.
 *
 * `endCapture` is attempted exactly once per run, from whichever path happens
 * first: the engine's scope disposer, the coordinator's safety disposer, or a
 * `beginCapture` ack that arrives after the run was cancelled. The optimistic
 * `begun` flag means a begin request that never produced an ack is still
 * followed by one restore attempt; the page answers `stale` for a capture it
 * never opened, which is harmless and keeps I13 one-sided.
 */
const createPageAdapter = (
  session: CoordinatorSession,
  captureId: CaptureId,
  signal: AbortSignal
): PageAdapter => {
  let begun = false;
  let endSent = false;
  let beginPending: Promise<unknown> | undefined;

  const restoreOnce = async (): Promise<void> => {
    if (endSent) {
      return;
    }
    endSent = true;
    await session
      .callPageOp({ captureId, kind: "endCapture" })
      .catch(() => null);
  };

  const attachRestore = (pending: Promise<unknown>): void => {
    const settle = async (): Promise<void> => {
      await pending.catch(() => null);
      if (beginPending === pending) {
        beginPending = undefined;
      }
      await restoreOnce();
    };
    void settle();
  };

  const restore = async (): Promise<void> => {
    const pending = beginPending;
    if (pending !== undefined) {
      attachRestore(pending);
      return;
    }
    if (begun) {
      await restoreOnce();
    }
  };

  const forward =
    <Kind extends PageOpKind>(kind: Kind) =>
    async (
      id: CaptureId,
      targetY?: number
    ): Promise<PageOpResultByKind[Kind]> => {
      signal.throwIfAborted();
      const op = (
        targetY === undefined
          ? { captureId: id, kind }
          : { captureId: id, kind, targetY }
      ) as Extract<PageOpRequest, { kind: Kind }>;
      const result = await session.callPageOp(op, signal);
      signal.throwIfAborted();
      return result;
    };

  const page: EnginePageSession = {
    beginCapture: async (id, mode) => {
      if (id !== captureId) {
        throw new Error("CaptureId mismatch");
      }
      signal.throwIfAborted();
      begun = true;
      endSent = false;

      // The request is not given the run signal: if it is cancelled we still
      // need its eventual ack to know whether the page opened the capture and
      // must be restored late.
      const ack = session.callPageOp({ captureId, kind: "beginCapture", mode });
      beginPending = ack;
      try {
        signal.throwIfAborted();
        const aborted = Promise.withResolvers<never>();
        const onAbort = (): void => {
          aborted.reject(
            signal.reason instanceof Error
              ? signal.reason
              : new Error("Capture aborted", { cause: signal.reason })
          );
        };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          const result = await Promise.race([ack, aborted.promise]);
          beginPending = undefined;
          return result;
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      } catch (error) {
        attachRestore(ack);
        throw error;
      }
    },
    endCapture: async (id) => {
      if (id !== captureId) {
        throw new Error("CaptureId mismatch");
      }
      await restoreOnce();
      return { ended: true };
    },
    hideForGrab: forward("hideForGrab"),
    measurePage: forward("measurePage"),
    prepareFullPage: forward("prepareFullPage"),
    scrollAndPin: forward("scrollAndPin"),
    showAfterGrab: forward("showAfterGrab"),
  };

  return { p: page, r: restore };
};

const failureFor = (error: unknown, run: ActiveRun): Failure => {
  if (error instanceof FailureError) {
    return error.failure;
  }
  if (run.a) {
    return { kind: run.a };
  }
  if (error instanceof ProtocolError) {
    return {
      kind: error.code === "disconnected" ? "sw-interrupted" : "cancelled",
    };
  }
  if (error instanceof Error && error.name === "AbortError") {
    return { kind: "cancelled" };
  }
  return { cause: error, kind: "unknown" };
};

const wireOutcome = (
  summary: delivery.DeliverySummary,
  bytes: number,
  truncated: boolean
): WireDeliverySummary => ({
  action: summary.action,
  bytes,
  heightDev: summary.height,
  mime: summary.mime,
  parts: summary.parts,
  truncated,
  widthDev: summary.width,
  ...(summary.truncationReason === undefined
    ? {}
    : { truncationReason: summary.truncationReason }),
  ...(summary.fallbackNotice === undefined
    ? {}
    : { fallbackNotice: summary.fallbackNotice }),
});

const notifyTerminal = (
  session: CoordinatorSession | undefined,
  event: SessionEvent
): void => {
  if (session?.connected !== true) {
    return;
  }
  try {
    session.sendEvent(event);
  } catch (error) {
    void error;
  }
};

const targetsFor = (
  caps: Capabilities,
  captureId: CaptureId,
  port: CoordinatorPort | undefined,
  announceClipboard:
    | ((
        request: ClipboardTransferRequest
      ) => ClipboardWriteOutcome | Promise<ClipboardWriteOutcome>)
    | undefined,
  announceSave: ((request: AnchorSaveRequest) => unknown) | undefined
): delivery.DeliveryTarget => ({
  save:
    caps.downloads === "page-anchor" &&
    port !== undefined &&
    announceSave !== undefined
      ? { announce: announceSave, captureId, kind: "page", port }
      : BACKGROUND_SAVE_TARGET,
  ...(port === undefined || announceClipboard === undefined
    ? {}
    : { clipboard: { announce: announceClipboard, captureId, port } }),
});

export const createCoordinator = (deps: CoordinatorDeps): Coordinator => {
  const registry = deps.deliveryRegistry ?? delivery.createDeliveryRegistry();
  const root = new Scope({ label: "coordinator" });
  const runsById = new Map<CaptureId, ActiveRun>();
  const holds = new Map<CaptureId, Hold>();
  const progressIntervalMs =
    deps.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
  const captureViewport = deps.captureViewport ?? platformCaptureViewport;
  const captureDocumentRect =
    deps.captureDocumentRect ?? platformCaptureDocumentRect;

  const forget = (captureId: CaptureId): void => {
    holds.delete(captureId);
  };

  const abortRun = async (
    run: ActiveRun,
    kind: AbortFailureKind
  ): Promise<void> => {
    run.a ??= kind;
    if (run.x === "delivering") {
      run.d = true;
      return;
    }
    await run.q.close();
  };

  const abortRuns = async (
    runs: readonly ActiveRun[],
    kind: AbortFailureKind
  ): Promise<void> => {
    await Promise.all(runs.map((run) => abortRun(run, kind)));
  };

  const releaseMatching = async (
    match: (hold: Hold) => boolean
  ): Promise<void> => {
    const owned = [...holds.entries()]
      .filter(([, hold]) => match(hold))
      .map(([captureId]) => captureId);
    await Promise.all(
      owned.map(async (captureId) => {
        await registry.dismiss(captureId);
        forget(captureId);
      })
    );
  };

  const execute = async (
    run: ActiveRun,
    plan: Plan,
    emitter: ProgressEmitter
  ): Promise<void> => {
    try {
      const caps =
        typeof deps.capabilities === "function"
          ? await deps.capabilities()
          : deps.capabilities;
      if (run.a) {
        throw new FailureError({ kind: run.a });
      }

      const output = await runWithFallback(enginesFor(plan.j, caps), plan.j, {
        action: plan.j.action,
        capabilities: caps,
        captureDocumentRect,
        captureId: run.c,
        captureViewport,
        format: run.f,
        onCaptured: emitter.c,
        onCommit: emitter.c,
        onProgress: emitter.p,
        pixels: deps.pixels,
        scope: run.q,
        signal: run.q.signal,
        tabId: run.t,
        windowId: run.w,
        ...(deps.actionStatus === undefined
          ? {}
          : { actionStatus: deps.actionStatus }),
        ...(plan.g === undefined ? {} : { page: plan.g }),
      });

      if (run.a) {
        throw new FailureError({ kind: run.a });
      }

      // Announce the delivery phase before closing the run scope, because
      // closing it stops the progress emitter. The page is already restored by
      // the engine's own attempt scope.
      run.x = "delivering";
      emitter.g();
      await run.q.close();
      if (run.a) {
        throw new FailureError({ kind: run.a });
      }

      const target = plan.t(caps);
      const handle = await delivery.deliver({
        action: plan.j.action,
        deliveryMode: plan.m,
        downloads: deps.downloads,
        encoded: output,
        sessionScope: plan.q,
        strategy: caps.clipboard,
        target,
        onLeaseRelease: () => {
          forget(run.c);
          void registry.dismiss(run.c).catch(() => null);
        },
        ...(deps.clipboardDeps ? { clipboardDeps: deps.clipboardDeps } : {}),
        ...(deps.leaseTtlMs ? { leaseTtlMs: deps.leaseTtlMs } : {}),
      });

      if (run.d) {
        if (!handle.released()) {
          await handle.release();
        }
        return;
      }

      const bytes = output.parts.reduce(
        (total, part) => total + part.blob.size,
        0
      );
      const truncated = output.truncated === true;
      if (handle.outcome.status === "done") {
        emitter.d(wireOutcome(handle.outcome.summary, bytes, truncated));
        return;
      }

      if (!handle.released()) {
        registry.set(run.c, handle);
        holds.set(run.c, {
          b: bytes,
          n: run.s?.nonce,
          r: handle.outcome.recoverable,
          s: target.save ?? BACKGROUND_SAVE_TARGET,
          t: run.t,
          u: run.s,
          y: handle.outcome.canRetryCopy,
          z: truncated,
        });
      }
      emitter.f(
        handle.outcome.failure,
        handle.outcome.recoverable,
        handle.outcome.canRetryCopy
      );
    } catch (error) {
      const failure = failureFor(error, run);
      await run.q.close();
      if (!run.d) {
        emitter.f(failure, false, false);
      }
    } finally {
      emitter.s();
      await run.q.close();
      deps.actionStatus?.clear(run.t);
      run.k();
      runsById.delete(run.c);
    }
  };

  const launch = (
    parent: Scope,
    tabId: number,
    windowId: number,
    session: CoordinatorSession | undefined,
    format: CaptureFormat,
    job: CaptureJob,
    deliveryMode: CaptureDelivery,
    send: (event: CaptureProgressEvent) => void,
    captured: ((id: CaptureId) => void) | undefined,
    makeTargets: (id: CaptureId, caps: Capabilities) => delivery.DeliveryTarget,
    signal?: AbortSignal
  ): Promise<StartResult> => {
    if ([...runsById.values()].some((run) => run.t === tabId)) {
      return Promise.reject(new FailureError({ kind: "busy" }));
    }
    if (session?.scope.signal.aborted) {
      return Promise.reject(new FailureError({ kind: "sw-interrupted" }));
    }

    const id = createCaptureId();
    const completion = Promise.withResolvers<undefined>();
    const run: ActiveRun = {
      a: undefined,
      c: id,
      d: false,
      f: format,
      k: () => {
        completion.resolve(undefined);
      },
      p: completion.promise,
      q: parent.child(),
      s: session,
      t: tabId,
      w: windowId,
      x: "running",
    };
    runsById.set(id, run);
    const emitter = createProgressEmitter(
      id,
      send,
      progressIntervalMs,
      run.q.signal,
      captured === undefined ? undefined : () => captured(id)
    );
    run.q.defer(emitter.s);

    let page: EnginePageSession | undefined;
    if (session !== undefined) {
      const adapter = createPageAdapter(session, id, run.q.signal);
      run.q.defer(adapter.r, { crossContext: true });
      page = adapter.p;
    }

    if (signal !== undefined) {
      const onAbort = (): void => {
        run.a ??= "cancelled";
        run.d = true;
        void run.q.close();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      run.q.defer(() => {
        signal.removeEventListener("abort", onAbort);
      });
    }

    const plan: Plan = {
      g: page,
      j: job,
      m: deliveryMode,
      q: parent,
      t: (caps) => makeTargets(id, caps),
    };

    void execute(run, plan, emitter);
    return Promise.resolve({ captureId: id });
  };

  const start = (
    session: CoordinatorSession,
    job: CaptureJob,
    options: StartOptions = {}
  ): Promise<StartResult> => {
    const announce = deps.announceClipboard;
    return launch(
      session.scope,
      session.tabId,
      options.windowId ?? 0,
      session,
      options.format ?? deps.format ?? "png",
      job,
      options.delivery ?? (job.action === "save" ? "save" : "background"),
      (event) => session.sendEvent(event),
      (id) => session.sendEvent({ captureId: id, kind: "captured" }),
      (id, caps) =>
        targetsFor(
          caps,
          id,
          session,
          announce === undefined
            ? undefined
            : (request) => announce(session, request),
          async (request) => {
            await session.callPageOp(
              {
                captureId: id,
                filename: request.filename,
                kind: "saveViaAnchor",
                mime: request.mime,
                transferId: request.transferId,
              },
              undefined,
              { timeoutMs: ANCHOR_SAVE_TIMEOUT_MS }
            );
            return { saved: true };
          }
        )
    );
  };

  const startDirect = (request: DirectCaptureRequest): Promise<StartResult> =>
    launch(
      root,
      request.tabId,
      request.windowId,
      undefined,
      request.format ?? deps.format ?? "png",
      request.job,
      request.delivery,
      (event) => request.emit(event),
      undefined,
      (id, caps) =>
        targetsFor(
          caps,
          id,
          request.port,
          request.announceClipboard,
          request.announceSave
        ),
      request.signal
    );

  const recover = async (
    captureId: CaptureId,
    attempt: Promise<delivery.RecoveryResult>
  ): Promise<delivery.RecoveryResult> => {
    const hold = holds.get(captureId);
    const result = await attempt;
    if (result.status === "done") {
      notifyTerminal(hold?.u, {
        captureId,
        kind: "done",
        outcome: wireOutcome(result.summary, hold?.b ?? 0, hold?.z ?? false),
      });
      forget(captureId);
    } else if (result.status === "failed") {
      // The lease is still retained, so the HUD must keep the same recovery
      // policy it had before the retry (copy stays copyable, save stays
      // saveable) instead of falling into a dead Try again button.
      notifyTerminal(hold?.u, {
        canRetryCopy: hold?.y ?? false,
        captureId,
        failure: result.failure,
        kind: "failed",
        recoverable: hold?.r ?? false,
      });
    } else {
      notifyTerminal(hold?.u, {
        canRetryCopy: false,
        captureId,
        failure: { kind: "sw-interrupted" },
        kind: "failed",
        recoverable: false,
      });
      forget(captureId);
    }
    return result;
  };

  const cancel = async (captureId: CaptureId): Promise<boolean> => {
    const run = runsById.get(captureId);
    if (run === undefined) {
      return false;
    }
    await abortRun(run, "cancelled");
    return true;
  };

  const saveRecovered = (
    captureId: CaptureId,
    signal?: AbortSignal
  ): Promise<delivery.RecoveryResult> =>
    recover(
      captureId,
      registry.saveRecovered(
        captureId,
        holds.get(captureId)?.s ?? BACKGROUND_SAVE_TARGET,
        signal
      )
    );

  const copyRecovered = (
    captureId: CaptureId,
    target: ClipboardTarget,
    signal?: AbortSignal
  ): Promise<delivery.RecoveryResult> =>
    recover(captureId, registry.copyRecovered(captureId, target, signal));

  const dismissRecovery = async (captureId: CaptureId): Promise<boolean> => {
    const dismissed = await registry.dismiss(captureId);
    if (dismissed) {
      forget(captureId);
    }
    return dismissed;
  };

  const touchHold = (captureId: CaptureId): boolean => {
    const handle = registry.get(captureId);
    return handle !== undefined && !handle.released();
  };

  const onTabActivated = async (input: TabActivatedInput): Promise<void> => {
    await abortRuns(
      [...runsById.values()].filter(
        (run) => run.w === input.windowId && run.t !== input.tabId
      ),
      "tab-changed"
    );
  };

  const onTabRemoved = async (tabId: number): Promise<void> => {
    await abortRuns(
      [...runsById.values()].filter((run) => run.t === tabId),
      "tab-changed"
    );
    await releaseMatching((hold) => hold.t === tabId);
  };

  const onSessionDisconnected = async (
    tabId: number,
    nonce: DocumentNonce
  ): Promise<void> => {
    const active = [...runsById.values()].filter(
      (run) => run.t === tabId && run.s?.nonce === nonce
    );
    await abortRuns(active, "sw-interrupted");
    await Promise.all(
      active.map(async (run) => {
        if (run.s !== undefined) {
          await run.s.scope.close();
        }
      })
    );
    await releaseMatching((hold) => hold.t === tabId && hold.n === nonce);
  };

  const whenSettled = (captureId: CaptureId): Promise<void> =>
    runsById.get(captureId)?.p ?? Promise.resolve();

  const dispose = async (): Promise<void> => {
    const active = [...runsById.values()];
    await abortRuns(active, "cancelled");
    await Promise.all(active.map((run) => run.p));
    await registry.clear();
    holds.clear();
    await root.close();
  };

  return {
    cancel,
    copyRecovered,
    dismissRecovery,
    dispose,
    onSessionDisconnected,
    onTabActivated,
    onTabRemoved,
    saveRecovered,
    start,
    startDirect,
    touchHold,
    whenSettled,
  };
};
