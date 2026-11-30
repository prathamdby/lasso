/**
 * Overlay unlisted script (Level 5 wiring only).
 *
 * Injected with `scripting.executeScript({ files: ["/overlay.js"] })` on the
 * user's action, so the entrypoint adds no content script, no host permission,
 * and no web-accessible resource. `main` implements the exact singleton
 * lifecycle on `globalThis.__lassoOverlay` (§8.1): a live link is "present", a
 * dead link re-sends `hello` with the same nonce and is "reconnected", and a
 * missing singleton boots the closed-shadow host.
 *
 * All behaviour lives below this file: the model owns selection phases, the
 * page agent owns page ops, chrome visibility owns the shutter, page input owns
 * the retargeting rules, and clipboard/downloads own their transports.
 */

import { createComponent, createEffect, createRoot } from "solid-js";
import { render } from "solid-js/web";
import { browser } from "wxt/browser";
import { defineUnlistedScript } from "wxt/utils/define-unlisted-script";

import type { Point, ViewportRect } from "../src/core/coords";
import { normalize, viewportRect } from "../src/core/coords";
import type {
  KeyIntent,
  OverlayPhase as InputPhase,
} from "../src/core/modifiers";
import { Scope } from "../src/core/scope";
import { servePageOps } from "../src/page/agent";
import type { PageAgent, SaveViaAnchorRequest } from "../src/page/agent";
import { createChromeVisibility } from "../src/page/chrome-visibility";
import { bindPageInput } from "../src/page/input";
import type { PageInputHandlers } from "../src/page/input";
import {
  meetsMinimumSelection,
  passesDragThreshold,
  resolvePickTarget,
} from "../src/page/pick";
import { armClipboard } from "../src/platform/clipboard";
import type {
  ArmClipboardResult,
  ArmedClipboard,
  ClipboardLike,
  ClipboardWriteOutcome,
} from "../src/platform/clipboard";
import { receiveAnchorDownload } from "../src/platform/downloads";
import type { BackgroundLink, RuntimeLike } from "../src/protocol/channel";
import { connectSession } from "../src/protocol/channel";
import type {
  CaptureId,
  DocumentNonce,
  WireEnvelope,
} from "../src/protocol/envelope";
import {
  createCaptureId,
  createDocumentNonce,
  isCaptureId,
} from "../src/protocol/envelope";
import type {
  CaptureDelivery,
  CaptureJob,
  ClipboardStrategy,
  CopyOutcome,
  DeliverySummary,
  DownloadsStrategy,
  SessionEvent,
  WelcomeEvent,
} from "../src/protocol/ops";
import { insetSetting, isInsetPx } from "../src/settings";
import type { InsetPx } from "../src/settings";
import { mountOverlay } from "../src/ui/host/host";
import type { OverlayHostHandle } from "../src/ui/host/host";
import { OverlayApp } from "../src/ui/overlay/overlay-app";
import { createOverlayModel } from "../src/ui/state/overlay-model";
import type {
  DoneOutcome,
  OverlayCaptureAction,
  OverlayJob,
  OverlayModel,
  OverlayOpenMode,
  OverlayProgress,
} from "../src/ui/state/overlay-model";

import overlayCss from "../src/ui/styles/overlay.css?inline";

const HOLD_INTERVAL_MS = 15_000;
// tokens.css also matches `:host` (as `:host, :root`) after host.css, so the
// capture-hiding rule is restated last: it must be the final `:host` rule in
// the adopted sheet for the cascade and for `check:bundle` (§8.1, I17).
const HIDDEN_HOST_RULE =
  ":host([data-lasso-hidden]) { visibility: hidden !important; }";

interface OverlayHello {
  readonly state: "booted" | "present" | "reconnected" | "styles-blocked";
  readonly nonce: string;
}

interface LassoOverlaySingleton {
  readonly host: OverlayHostHandle;
  readonly link: BackgroundLink;
  readonly model: OverlayModel;
  readonly nonce: DocumentNonce;
  readonly openPreview: (mode: OverlayOpenMode) => void;
  readonly pageAgent: PageAgent;
  readonly scope: Scope;
  readonly shortcutLabel: () => string;
}

interface GlobalWithOverlay {
  __lassoOverlay?: LassoOverlaySingleton;
}

interface CaptureIdSlot {
  current: CaptureId;
}

interface ActiveClipboard {
  readonly armed: ArmedClipboard;
  readonly controller: AbortController;
  readonly slot: CaptureIdSlot;
  outcome: ClipboardWriteOutcome | undefined;
  transferId: string | undefined;
  transferStarted: boolean;
}

interface TransferNotice {
  readonly captureId: CaptureId;
  readonly transferId: string;
}

const globalScope = globalThis as typeof globalThis & GlobalWithOverlay;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isRuntimeAlive = (): boolean => {
  try {
    return browser.runtime.id.length > 0;
  } catch {
    return false;
  }
};

const readTransferNotice = (envelope: WireEnvelope): TransferNotice | null => {
  if (envelope.kind !== "evt") {
    return null;
  }
  const { event } = envelope;
  if (!isRecord(event)) {
    return null;
  }
  if (
    event.kind !== "transfer" ||
    !isCaptureId(event.captureId) ||
    typeof event.transferId !== "string" ||
    event.transferId.length === 0
  ) {
    return null;
  }
  return { captureId: event.captureId, transferId: event.transferId };
};

const toCaptureJob = (
  job: OverlayJob,
  action: OverlayCaptureAction
): CaptureJob => {
  const base = { action, mode: job.mode };
  return job.rect === undefined ? base : { ...base, rect: job.rect };
};

const copyOutcomeFor = (outcome: ClipboardWriteOutcome): CopyOutcome => {
  if (outcome.ok) {
    return "written";
  }
  return outcome.kind === "too-large" ? "too-large" : "blocked";
};

const doneOutcomeFor = (summary: DeliverySummary): DoneOutcome => ({
  action: summary.action,
  heightDev: summary.heightDev,
  mime: summary.mime,
  parts: summary.parts,
  truncated: summary.truncated,
  widthDev: summary.widthDev,
  ...(summary.truncationReason === undefined
    ? {}
    : { truncationReason: summary.truncationReason }),
  ...(summary.fallbackNotice === undefined
    ? {}
    : { fallbackNotice: summary.fallbackNotice }),
});

const resizePlatform = (): "mac" | "win" | "linux" => {
  const platform = navigator.platform.toLowerCase();
  if (platform.includes("mac")) {
    return "mac";
  }
  if (platform.includes("win")) {
    return "win";
  }
  return "linux";
};

const inputPhaseFor = (model: OverlayModel): InputPhase => {
  switch (model.phase()) {
    case "locked": {
      return model.pickCount() > 1 ? "pick-add" : "locked";
    }
    case "resizing": {
      return "resizing";
    }
    case "running": {
      return "running";
    }
    case "done": {
      return "done";
    }
    case "error": {
      return "error";
    }
    default: {
      return "preview";
    }
  }
};

const context = (): {
  readonly scroll: Point;
  readonly viewport: { readonly width: number; readonly height: number };
} => ({
  scroll: { x: window.scrollX, y: window.scrollY },
  viewport: { height: window.innerHeight, width: window.innerWidth },
});

const rectForTarget = (target: Element): ViewportRect | null => {
  const rect = target.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return null;
  }
  return viewportRect(rect.x, rect.y, rect.width, rect.height);
};

const isOverlayChrome = (target: EventTarget | null): boolean =>
  target instanceof Element &&
  (target.closest(".v2-handle") !== null ||
    target.closest(".v2-toolbar") !== null);

const pickAt = (
  x: number,
  y: number,
  host: Element
): { readonly rect: ViewportRect; readonly target: Element } | null => {
  const target = resolvePickTarget(x, y, host);
  if (target === null) {
    return null;
  }
  const rect = rectForTarget(target);
  return rect === null ? null : { rect, target };
};

const dragRect = (start: Point, end: Point): ViewportRect =>
  normalize(start.x, start.y, end.x, end.y, {
    height: window.innerHeight,
    width: window.innerWidth,
  });

const handleInsetChange = (insetPx: InsetPx): void => {
  void insetSetting.setValue(insetPx).catch(() => null);
};

const boot = (): OverlayHello => {
  const nonce = createDocumentNonce();
  const overlayScope = new Scope({ label: "overlay" });
  const model = createOverlayModel({ platform: resizePlatform() });
  const link = connectSession(nonce, {
    runtime: browser.runtime as unknown as RuntimeLike,
  });

  overlayScope.defer(() => link.close(), { label: "session link" });

  let activeCaptureId: CaptureId | undefined;
  let recoveryCaptureId: CaptureId | undefined;
  let clipboardStrategy: ClipboardStrategy = "page-promise";
  let downloadsStrategy: DownloadsStrategy = "page-anchor";
  let activeClipboard: ActiveClipboard | undefined;
  let shortcutLabel = "";
  let holdTimer: ReturnType<typeof setInterval> | undefined;
  let dragPointerId: number | null = null;
  let dragStart: Point = { x: 0, y: 0 };
  let dragDrawing = false;
  let dragCandidate: {
    readonly rect: ViewportRect;
    readonly target: Element;
  } | null = null;

  const stopHold = (): void => {
    if (holdTimer !== undefined) {
      clearInterval(holdTimer);
      holdTimer = undefined;
    }
  };

  const startHold = (captureId: CaptureId): void => {
    stopHold();
    holdTimer = setInterval(() => {
      if (recoveryCaptureId !== captureId) {
        return;
      }
      void link.request({ captureId, kind: "hold" }).catch(() => null);
    }, HOLD_INTERVAL_MS);
  };

  const clearClipboard = (reason: string): void => {
    const current = activeClipboard;
    if (current === undefined) {
      return;
    }
    activeClipboard = undefined;
    current.controller.abort();
    current.armed.abort(reason);
  };

  const reportCopyOutcome = (
    clipboard: ActiveClipboard,
    outcome: ClipboardWriteOutcome
  ): void => {
    // The background only trusts this command for a page-promise write: it is
    // the real `navigator.clipboard.write` answer, delivered after the bytes.
    const { transferId } = clipboard;
    if (transferId === undefined) {
      return;
    }
    const reason = outcome.ok ? undefined : outcome.reason;
    try {
      link.sendCommand({
        captureId: clipboard.slot.current,
        kind: "copyOutcome",
        outcome: copyOutcomeFor(outcome),
        transferId,
        ...(reason === undefined ? {} : { reason }),
      });
    } catch (error) {
      void error;
    }
  };

  const trackClipboard = (
    armed: ArmedClipboard,
    slot: CaptureIdSlot
  ): ActiveClipboard => {
    const clipboard: ActiveClipboard = {
      armed,
      controller: new AbortController(),
      outcome: undefined,
      slot,
      transferId: undefined,
      transferStarted: false,
    };
    void armed.result
      .then((outcome) => {
        clipboard.outcome = outcome;
        if (!clipboard.transferStarted) {
          // No transfer id exists yet, so there is nothing to answer; the
          // announce is reported as soon as `handleRaw` sees it.
          return null;
        }
        reportCopyOutcome(clipboard, outcome);
        if (activeClipboard === clipboard) {
          activeClipboard = undefined;
        }
        return null;
      })
      .catch(() => null);
    activeClipboard = clipboard;
    return clipboard;
  };

  const armCopy = (slot: CaptureIdSlot): ArmClipboardResult => {
    // The click handler runs this synchronously: `clipboard.write` must see the
    // user activation. The CaptureId slot is filled from the first transfer or
    // the start response; `armClipboard` reads it only when bytes arrive.
    const result = armClipboard({
      clipboard: navigator.clipboard as unknown as ClipboardLike,
      get captureId() {
        return slot.current;
      },
      isSecureContext: window.isSecureContext,
      port: link,
    });
    if (result.status === "armed") {
      void result.result.catch(() => null);
    }
    return result;
  };

  const prepareClipboard = (): ActiveClipboard | undefined => {
    if (clipboardStrategy !== "page-promise") {
      return undefined;
    }
    const slot: CaptureIdSlot = { current: createCaptureId() };
    const result = armCopy(slot);
    if (result.status !== "armed") {
      return undefined;
    }
    return trackClipboard(result, slot);
  };

  const deliveryFor = (
    action: OverlayCaptureAction,
    clipboard: ActiveClipboard | undefined
  ): CaptureDelivery => {
    if (action === "copy") {
      if (clipboard !== undefined) {
        return "page-promise";
      }
      return clipboardStrategy === "page-promise" ? "recover" : "background";
    }
    return downloadsStrategy === "page-anchor" ? "save" : "background";
  };

  const beginRun = async (
    action: OverlayCaptureAction,
    clipboard: ActiveClipboard | undefined
  ): Promise<void> => {
    const job = model.lastJob();
    if (job === null) {
      clearClipboard("No capture job");
      return;
    }

    try {
      const response = await link.request({
        delivery: deliveryFor(action, clipboard),
        job: toCaptureJob(job, action),
        kind: "start",
      });
      activeCaptureId = response.captureId;
      if (clipboard !== undefined) {
        clipboard.slot.current = response.captureId;
      }
    } catch (error) {
      void error;
      clearClipboard("The capture could not start");
      activeCaptureId = undefined;
      recoveryCaptureId = undefined;
      model.fail({ kind: "sw-interrupted" }, { recoverable: false });
    }
  };

  const handleCapture = (action: OverlayCaptureAction): void => {
    if (model.phase() !== "running") {
      return;
    }
    const clipboard = action === "copy" ? prepareClipboard() : undefined;
    void beginRun(action, clipboard);
  };

  const handleRetry = (): void => {
    if (model.phase() !== "running") {
      return;
    }
    const action = model.action() ?? "copy";
    const clipboard = action === "copy" ? prepareClipboard() : undefined;
    activeCaptureId = undefined;
    recoveryCaptureId = undefined;
    void beginRun(action, clipboard);
  };

  const handleCopyRecovered = (): void => {
    if (model.phase() !== "running") {
      return;
    }
    const captureId = recoveryCaptureId ?? activeCaptureId;
    if (captureId === undefined) {
      model.fail({ kind: "sw-interrupted" }, { recoverable: false });
      return;
    }
    const slot: CaptureIdSlot = { current: captureId };
    const result = armCopy(slot);
    if (result.status !== "armed") {
      model.fail({ kind: "clipboard-blocked" }, { recoverable: true });
      return;
    }
    trackClipboard(result, slot);
    activeCaptureId = captureId;

    const requestCopy = async (): Promise<void> => {
      try {
        const response = await link.request({
          captureId,
          delivery: "page-promise",
          kind: "copyRecovered",
        });
        if (!response.started) {
          clearClipboard("The clipboard retry did not start");
          model.fail({ kind: "sw-interrupted" }, { recoverable: false });
        }
      } catch (error) {
        void error;
        clearClipboard("The clipboard retry could not start");
        model.fail({ kind: "sw-interrupted" }, { recoverable: false });
      }
    };
    void requestCopy();
  };

  const handleSaveRecovered = (): void => {
    if (model.phase() !== "running") {
      return;
    }
    const captureId = recoveryCaptureId ?? activeCaptureId;
    if (captureId === undefined) {
      model.fail({ kind: "sw-interrupted" }, { recoverable: false });
      return;
    }

    const requestSave = async (): Promise<void> => {
      try {
        const result = await link.request({
          captureId,
          kind: "saveRecovered",
        });
        if (result.outcome === "saved") {
          activeCaptureId = undefined;
          recoveryCaptureId = undefined;
          model.finish();
          return;
        }
        activeCaptureId = undefined;
        recoveryCaptureId = undefined;
        model.fail({ kind: "sw-interrupted" }, { recoverable: false });
      } catch (error) {
        void error;
        model.fail({ kind: "sw-interrupted" }, { recoverable: false });
      }
    };
    void requestSave();
  };

  const dismissRecovery = (): void => {
    if (recoveryCaptureId === undefined) {
      return;
    }
    try {
      link.sendCommand({
        captureId: recoveryCaptureId,
        kind: "dismissRecovery",
      });
    } catch (error) {
      void error;
    }
  };

  // A shortcut reopen leaves the error HUD, so the background must release the
  // retained lease before the overlay forgets which capture owned it (I22).
  const releaseErrorLease = (): void => {
    if (model.phase() !== "error") {
      return;
    }
    const captureId = recoveryCaptureId;
    if (captureId === undefined) {
      return;
    }
    recoveryCaptureId = undefined;
    activeCaptureId = undefined;
    try {
      link.sendCommand({ captureId, kind: "dismissRecovery" });
    } catch (error) {
      void error;
    }
  };

  const closeOverlay = (): void => {
    stopHold();
    clearClipboard("The overlay closed");
    activeClipboard = undefined;
    activeCaptureId = undefined;
    recoveryCaptureId = undefined;
    void overlayScope.close();
  };

  const handleDismiss = (): void => {
    dismissRecovery();
    closeOverlay();
  };

  const handleCancel = (): void => {
    if (activeCaptureId !== undefined) {
      try {
        link.sendCommand({ captureId: activeCaptureId, kind: "cancel" });
      } catch (error) {
        void error;
      }
    }
    dismissRecovery();
    closeOverlay();
  };

  const openPreview = (mode: OverlayOpenMode): void => {
    if (mounted.ok) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== mounted.host) {
        active.blur();
      }
    }
    releaseErrorLease();
    if (mode === "preview") {
      model.reopenPreview();
      return;
    }
    // Every other mode arms the real page session, so a full-page launch locks
    // the full-viewport selection instead of capturing without a session.
    model.openInMode(mode, context());
  };

  const handleWelcome = (welcome: WelcomeEvent): void => {
    const {
      clipboardStrategy: nextClipboardStrategy,
      downloadsStrategy: nextDownloadsStrategy,
      format,
      insetPx,
      shortcutLabel: nextShortcutLabel,
    } = welcome;
    clipboardStrategy = nextClipboardStrategy;
    downloadsStrategy = nextDownloadsStrategy;
    shortcutLabel = nextShortcutLabel;
    model.setFormat(format);
    if (isInsetPx(insetPx)) {
      model.applyInset(insetPx);
    }
  };

  const handleProgress = (event: {
    readonly done?: number;
    readonly phase: OverlayProgress["phase"];
    readonly total?: number;
  }): void => {
    activeClipboard?.armed.touchProgress();
    let update: OverlayProgress;
    if (event.done === undefined) {
      update = { phase: event.phase };
    } else if (event.total === undefined) {
      update = { done: event.done, phase: event.phase };
    } else {
      update = { done: event.done, phase: event.phase, total: event.total };
    }
    model.progress(update);
  };

  const settleClipboardForDone = (): void => {
    const current = activeClipboard;
    if (current === undefined) {
      return;
    }
    if (current.transferStarted) {
      // A reached transfer settles through `copyOutcome`; never abort the real
      // clipboard write just because its success event raced ahead of it.
      return;
    }
    clearClipboard("The capture finished");
  };

  const handleEvent = (event: SessionEvent): void => {
    switch (event.kind) {
      case "welcome": {
        handleWelcome(event);
        break;
      }
      case "openPreview": {
        openPreview(event.mode ?? "preview");
        break;
      }
      case "captured": {
        break;
      }
      case "progress": {
        handleProgress(event);
        break;
      }
      case "done": {
        activeCaptureId = undefined;
        recoveryCaptureId = undefined;
        settleClipboardForDone();
        model.finish(doneOutcomeFor(event.outcome));
        break;
      }
      case "failed": {
        clearClipboard("The capture failed");
        if (event.recoverable) {
          recoveryCaptureId = event.captureId;
          activeCaptureId = event.captureId;
        } else {
          recoveryCaptureId = undefined;
          activeCaptureId = undefined;
        }
        model.fail(event.failure, {
          canRetryCopy: event.canRetryCopy,
          recoverable: event.recoverable,
        });
        break;
      }
      case "stale": {
        break;
      }
      default: {
        break;
      }
    }
  };

  const handleRaw = (envelope: WireEnvelope): void => {
    const notice = readTransferNotice(envelope);
    const current = activeClipboard;
    if (notice === null || current === undefined) {
      return;
    }
    if (activeCaptureId !== undefined && notice.captureId !== activeCaptureId) {
      return;
    }
    if (current.transferStarted) {
      return;
    }
    current.transferStarted = true;
    current.slot.current = notice.captureId;
    current.transferId = notice.transferId;
    const settled = current.outcome;
    if (settled !== undefined) {
      // The write failed before this announce arrived; report it now so the
      // background's delivery settles instead of waiting forever.
      reportCopyOutcome(current, settled);
      if (activeClipboard === current) {
        activeClipboard = undefined;
      }
      return;
    }
    current.armed.beginTransfer(notice.transferId, current.controller.signal);
  };

  const renderView = (rootEl: HTMLElement): (() => void) =>
    render(
      () =>
        createComponent(OverlayApp, {
          model,
          onCancel: handleCancel,
          onCapture: handleCapture,
          onClose: closeOverlay,
          onCopyRecovered: handleCopyRecovered,
          onDismiss: handleDismiss,
          onInsetChange: handleInsetChange,
          onRetry: handleRetry,
          onSaveRecovered: handleSaveRecovered,
        }),
      rootEl
    );

  const mounted = mountOverlay({
    cssText: `${overlayCss}\n${HIDDEN_HOST_RULE}`,
    renderView,
    scope: overlayScope,
  });

  if (!mounted.ok) {
    void overlayScope.close();
    return { nonce, state: "styles-blocked" };
  }

  const onSaveViaAnchor = async (
    request: SaveViaAnchorRequest
  ): Promise<void> => {
    const root = mounted.rootEl.getRootNode();
    if (!(root instanceof ShadowRoot)) {
      throw new TypeError(
        "The Lasso overlay host is not inside its shadow root"
      );
    }
    await receiveAnchorDownload({
      captureId: request.captureId,
      container: root,
      filename: request.filename,
      mime: request.mime,
      port: link,
      scope: overlayScope,
      signal: request.signal,
      transferId: request.transferId,
    });
  };

  const chromeVisibility = createChromeVisibility({ host: mounted });
  const pageAgent = servePageOps(link, {
    chromeVisibility,
    host: mounted.host,
    onSaveViaAnchor,
    overlayScope,
    win: window,
  });

  const handleDisconnect = (): void => {
    if (!isRuntimeAlive()) {
      void overlayScope.close();
      return;
    }
    if (model.phase() !== "running") {
      return;
    }
    void pageAgent.abortActiveCapture();
    clearClipboard("The background worker stopped");
    activeCaptureId = undefined;
    recoveryCaptureId = undefined;
    model.fail({ kind: "sw-interrupted" }, { recoverable: false });
  };

  const unsubscribeEvent = link.onEvent(handleEvent);
  const unsubscribeRaw = link.onRaw(handleRaw);
  const unsubscribeDisconnect = link.onDisconnect(handleDisconnect);
  overlayScope.defer(unsubscribeEvent, { label: "session event listener" });
  overlayScope.defer(unsubscribeRaw, { label: "session raw listener" });
  overlayScope.defer(unsubscribeDisconnect, {
    label: "session disconnect listener",
  });

  const finishPointer = (event: PointerEvent, cancelled: boolean): void => {
    if (dragPointerId !== event.pointerId) {
      return;
    }
    dragPointerId = null;
    const candidate = dragCandidate;
    dragCandidate = null;
    const wasDrawing = dragDrawing;
    dragDrawing = false;

    if (cancelled) {
      if (wasDrawing) {
        if (model.mode() === "freestyle") {
          model.openInMode("freestyle", context());
        } else {
          model.reopenPreview();
        }
      }
      return;
    }

    if (wasDrawing) {
      const rect = model.rect();
      if (rect !== null && meetsMinimumSelection(rect)) {
        model.lockDrawing(context());
      } else if (model.mode() === "freestyle") {
        model.openInMode("freestyle", context());
      } else {
        model.reopenPreview();
      }
      return;
    }

    if (candidate !== null && model.mode() !== "freestyle") {
      const phase = model.phase();
      if (phase === "preview" || phase === "hover") {
        model.selectElement(candidate.target, candidate.rect, context());
      }
    }
  };

  let lastPointer: Point | null = null;

  const rememberPointer = (event: PointerEvent): void => {
    lastPointer = { x: event.clientX, y: event.clientY };
  };

  // Shift-hover previews the union. The click still commits through addMember.
  const previewShiftHover = (shiftHeld: boolean, point: Point | null): void => {
    if (
      !shiftHeld ||
      point === null ||
      model.phase() !== "locked" ||
      model.mode() !== "element"
    ) {
      model.previewMember(null);
      return;
    }
    const pick = pickAt(point.x, point.y, mounted.host);
    model.previewMember(pick === null ? null : pick.rect);
  };

  const handlers: PageInputHandlers = {
    getPhase: () => inputPhaseFor(model),
    onKeyIntent: (intent: KeyIntent, event: KeyboardEvent) => {
      void event;
      if (intent === "cancel") {
        if (model.phase() === "error" && recoveryCaptureId !== undefined) {
          dismissRecovery();
        }
        if (model.phase() === "running" && activeCaptureId !== undefined) {
          try {
            link.sendCommand({
              captureId: activeCaptureId,
              kind: "cancel",
            });
          } catch (error) {
            void error;
          }
        }
        model.dismiss();
        closeOverlay();
        return;
      }

      if (intent === "copy") {
        if (model.phase() === "error") {
          if (model.copyRecovered()) {
            handleCopyRecovered();
          }
          return;
        }
        if (model.beginCapture("copy")) {
          handleCapture("copy");
        }
        return;
      }

      if (intent === "save") {
        if (model.phase() === "error") {
          if (model.saveRecovered()) {
            handleSaveRecovered();
          }
          return;
        }
        if (model.beginCapture("save")) {
          handleCapture("save");
        }
      }
    },
    onPointerDown: (event: PointerEvent) => {
      rememberPointer(event);
      if (event.button !== 0) {
        return;
      }
      const { host } = mounted;
      const phase = model.phase();
      if (phase === "locked") {
        if (!event.shiftKey) {
          return;
        }
        const pick = pickAt(event.clientX, event.clientY, host);
        if (pick !== null) {
          model.addMember(pick.target, pick.rect);
        }
        return;
      }
      if (phase !== "preview" && phase !== "hover") {
        return;
      }

      dragPointerId = event.pointerId;
      dragStart = { x: event.clientX, y: event.clientY };
      dragDrawing = false;
      if (model.mode() === "freestyle") {
        dragCandidate = null;
        return;
      }
      dragCandidate = pickAt(event.clientX, event.clientY, host);
      if (dragCandidate !== null) {
        model.hover(dragCandidate.rect, dragCandidate.target);
      }
    },
    onPointerMove: (event: PointerEvent) => {
      rememberPointer(event);
      if (dragPointerId === event.pointerId) {
        const end = { x: event.clientX, y: event.clientY };
        if (!dragDrawing) {
          if (!passesDragThreshold(dragStart, end)) {
            return;
          }
          if (!model.beginDraw(dragRect(dragStart, end), context())) {
            return;
          }
          dragDrawing = true;
          return;
        }
        model.updateDraw(dragRect(dragStart, end));
        return;
      }

      const phase = model.phase();
      if (phase === "locked") {
        previewShiftHover(event.shiftKey, lastPointer);
        return;
      }
      if (phase !== "preview" && phase !== "hover") {
        return;
      }
      // Hover-pick is armed only after Pick element. Quick preview stays a
      // menu while the pointer travels toward its buttons.
      if (model.mode() !== "element") {
        return;
      }
      const pick = pickAt(event.clientX, event.clientY, mounted.host);
      if (pick === null) {
        model.hover(null);
        return;
      }
      model.hover(pick.rect, pick.target);
    },
    onPointerUp: (event: PointerEvent) => {
      finishPointer(event, false);
    },
    onPointerCancel: (event: PointerEvent) => {
      finishPointer(event, true);
    },
  };

  bindPageInput(overlayScope, mounted.host, handlers, window);

  // A locked selection paints a scrim, so page pointer events are retargeted
  // to the host. Shift+click must still add a member: listen inside the closed
  // root and hit-test through the scrim by coordinates.
  const onShiftAdd = (event: PointerEvent): void => {
    if (
      event.button !== 0 ||
      !event.shiftKey ||
      model.phase() !== "locked" ||
      model.mode() !== "element" ||
      !(event.target instanceof Element) ||
      !event.target.classList.contains("v2-scrim")
    ) {
      return;
    }
    const pick = pickAt(event.clientX, event.clientY, mounted.host);
    if (pick === null) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    model.addMember(pick.target, pick.rect);
  };
  const onOverlayPointerMove = (event: PointerEvent): void => {
    rememberPointer(event);
    if (model.phase() !== "locked" || model.mode() !== "element") {
      return;
    }
    if (!event.shiftKey || isOverlayChrome(event.target)) {
      model.previewMember(null);
      return;
    }
    previewShiftHover(true, lastPointer);
  };

  const onShiftKey = (event: KeyboardEvent): void => {
    if (event.key !== "Shift" || event.repeat) {
      return;
    }
    if (event.type === "keyup") {
      model.previewMember(null);
      return;
    }
    previewShiftHover(event.shiftKey, lastPointer);
  };

  const clearShiftPreview = (): void => {
    model.previewMember(null);
  };

  mounted.rootEl.addEventListener("pointerdown", onShiftAdd, true);
  mounted.rootEl.addEventListener("pointermove", onOverlayPointerMove, true);
  window.addEventListener("keydown", onShiftKey, true);
  window.addEventListener("keyup", onShiftKey, true);
  window.addEventListener("blur", clearShiftPreview);
  overlayScope.defer(
    () => {
      mounted.rootEl.removeEventListener("pointerdown", onShiftAdd, true);
      mounted.rootEl.removeEventListener(
        "pointermove",
        onOverlayPointerMove,
        true
      );
      window.removeEventListener("keydown", onShiftKey, true);
      window.removeEventListener("keyup", onShiftKey, true);
      window.removeEventListener("blur", clearShiftPreview);
    },
    { label: "shift add member" }
  );

  const disposeHold = createRoot((dispose) => {
    createEffect(() => {
      const shouldHold = model.phase() === "error" && model.recoverable();
      const captureId = recoveryCaptureId;
      if (shouldHold && captureId !== undefined) {
        startHold(captureId);
        return;
      }
      stopHold();
    });
    return dispose;
  });
  overlayScope.defer(disposeHold, { label: "recovery hold" });
  overlayScope.defer(stopHold, { label: "recovery hold timer" });

  const onPageHide = (): void => {
    void overlayScope.close();
  };
  window.addEventListener("pagehide", onPageHide, { once: true });
  overlayScope.defer(() => {
    window.removeEventListener("pagehide", onPageHide);
  });

  const singleton: LassoOverlaySingleton = {
    host: mounted,
    link,
    model,
    nonce,
    openPreview,
    pageAgent,
    scope: overlayScope,
    shortcutLabel: () => shortcutLabel,
  };
  globalScope.__lassoOverlay = singleton;
  overlayScope.defer(() => {
    if (globalScope.__lassoOverlay === singleton) {
      delete globalScope.__lassoOverlay;
    }
  });

  void link.ensureConnected().catch(() => null);
  return { nonce, state: "booted" };
};

const run = (): OverlayHello => {
  const existing = globalScope.__lassoOverlay;
  if (existing === undefined || existing.scope.signal.aborted) {
    return boot();
  }

  if (existing.link.connected()) {
    existing.openPreview("preview");
    return { nonce: existing.nonce, state: "present" };
  }

  // The SW can restart while the picker stays open. Keep the same document
  // nonce and send `hello` again; never report a dead port as "present".
  void existing.link.ensureConnected().catch(() => null);
  existing.openPreview("preview");
  return { nonce: existing.nonce, state: "reconnected" };
};

export default defineUnlistedScript(() => run());
