/**
 * Popup entrypoint.
 *
 * Everything the first frame needs is resolved before Solid mounts, so the
 * popup never paints a provisional state and swaps: the active tab URL is
 * classified, file-scheme access is read for `file:` URLs, the real command
 * binding comes from `commands.getAll()`, and the stored format is loaded in
 * parallel.
 *
 * The popup port is created lazily on the first action. Normal overlay actions
 * ask the background to open the overlay and close the popup. Direct captures
 * run in the background; on the click-armed clipboard path the popup arms a
 * `ClipboardItem` synchronously in the click handler and receives the PNG over
 * its own port.
 */

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { browser } from "wxt/browser";

import { detectBrowser } from "../../src/platform/capabilities";
import type { BrowserKind } from "../../src/platform/capabilities";
import { armClipboard } from "../../src/platform/clipboard";
import type {
  ArmedClipboard,
  ClipboardLike,
} from "../../src/platform/clipboard";
import { triggerAnchorDownload } from "../../src/platform/downloads";
import type {
  RestrictedReason,
  UrlClassification,
} from "../../src/platform/injector";
import { classifyUrl } from "../../src/platform/injector";
import { createByteReceiver } from "../../src/protocol/bytes";
import type { RuntimeLike } from "../../src/protocol/channel";
import { connectPopup } from "../../src/protocol/channel";
import type { CaptureId } from "../../src/protocol/envelope";
import { createCaptureId } from "../../src/protocol/envelope";
import type {
  PopupDirectMode,
  PopupDoneEvent,
  PopupEvent,
  PopupFailedEvent,
  PopupOverlayMode,
  PopupTransferEvent,
} from "../../src/protocol/ops";
import type { ImageFormat } from "../../src/settings";
import { formatSetting } from "../../src/settings";
import {
  causeLabel,
  copy,
  formatDimensions,
  savedLabel,
} from "../../src/ui/copy";
import type { CauseFailure } from "../../src/ui/copy";
import { PopupApp } from "../../src/ui/popup/popup-app";
import type {
  PopupCaptureView,
  PopupInitialState,
  PopupNotice,
} from "../../src/ui/popup/popup-app";
import type {
  OverlayCaptureAction,
  OverlayCaptureMode,
} from "../../src/ui/state/overlay-model";

import "../../src/ui/styles/popup.css";

const COMMAND_NAME = "open-preview";
const DONE_HOLD_MS = 2400;
const CLOSE_EXIT_MS = 150;
const NO_TAB_ID = -1;

const RESTRICTED_REASONS: ReadonlySet<string> = new Set<RestrictedReason>([
  "browser-protected",
  "file-needs-access",
  "styles-blocked",
  "gone",
]);

const isRestrictedReason = (value: unknown): value is RestrictedReason =>
  typeof value === "string" && RESTRICTED_REASONS.has(value);

interface Startup {
  readonly classification: UrlClassification;
  readonly format: ImageFormat;
  readonly shortcut: string | undefined;
  readonly tabId: number;
  readonly url: string;
}

const readCommandShortcut = (
  commands: readonly { readonly name?: string; readonly shortcut?: string }[]
): string | undefined => {
  const command = commands.find((entry) => entry.name === COMMAND_NAME);
  const shortcut = command?.shortcut?.trim() ?? "";
  return shortcut.length === 0 ? undefined : shortcut;
};

const readFormat = async (): Promise<ImageFormat> => {
  try {
    return await formatSetting.getValue();
  } catch {
    return "png";
  }
};

const readFileSchemeAccess = async (file: boolean): Promise<boolean> => {
  if (!file) {
    return false;
  }
  try {
    const api = browser as unknown as {
      readonly extension?: {
        readonly isAllowedFileSchemeAccess?: () => boolean | Promise<boolean>;
      };
    };
    const check = api.extension?.isAllowedFileSchemeAccess;
    if (typeof check !== "function") {
      return false;
    }
    return (await check()) === true;
  } catch {
    return false;
  }
};

const loadStartup = async (): Promise<Startup> => {
  const tabsPromise = browser.tabs.query({
    active: true,
    currentWindow: true,
  });
  const commandsPromise = browser.commands.getAll();
  const formatPromise = readFormat();

  let tab:
    | { readonly id?: number | undefined; readonly url?: string | undefined }
    | undefined;
  try {
    [tab] = await tabsPromise;
  } catch {
    tab = undefined;
  }

  const url = tab?.url ?? "";
  const fileSchemeAccess = await readFileSchemeAccess(url.startsWith("file:"));

  let commands: readonly {
    readonly name?: string;
    readonly shortcut?: string;
  }[] = [];
  try {
    commands = await commandsPromise;
  } catch {
    commands = [];
  }

  const format = await formatPromise;
  const classification = classifyUrl(url, detectBrowser(navigator.userAgent), {
    fileSchemeAccess,
  });

  return {
    classification,
    format,
    shortcut: readCommandShortcut(commands),
    tabId: tab?.id ?? NO_TAB_ID,
    url,
  };
};

const initialFromStartup = (startup: Startup): PopupInitialState => {
  if (startup.classification.kind === "allowed") {
    return {
      format: startup.format,
      mode: "normal",
      shortcut: startup.shortcut,
    };
  }
  return {
    directCaptureAllowed: startup.classification.directCaptureAllowed,
    format: startup.format,
    mode: "restricted",
    restrictedReason: startup.classification.kind,
    shortcut: startup.shortcut,
  };
};

interface DirectCapture {
  readonly action: OverlayCaptureAction;
  readonly controller: AbortController;
  readonly mode: PopupDirectMode;
  readonly slot: { current: CaptureId };
  armed?: ArmedClipboard;
  captureId?: CaptureId;
  savePromise?: Promise<void>;
  transferStarted: boolean;
}

interface DirectRequest {
  readonly action: OverlayCaptureAction;
  readonly mode: PopupDirectMode;
}

const formatProgressLabel = (
  event: {
    readonly done?: number | undefined;
    readonly phase: string;
    readonly total?: number | undefined;
  },
  action: OverlayCaptureAction
): string => {
  switch (event.phase) {
    case "capturing": {
      return copy.capturing;
    }
    case "stitching": {
      return event.done === undefined || event.total === undefined
        ? copy.capturing
        : copy.stitching(event.done, event.total);
    }
    case "encoding": {
      return copy.encoding;
    }
    case "delivering": {
      return action === "copy" ? copy.copying : copy.saving;
    }
    default: {
      return action === "copy" ? copy.copying : copy.saving;
    }
  }
};

const labelForOutcome = (
  action: OverlayCaptureAction,
  mime: string,
  parts: number,
  fallbackNotice?: string
): string =>
  action === "copy"
    ? "Copied to clipboard"
    : savedLabel(mime, parts, fallbackNotice);

const noticeForOutcome = (
  outcome: PopupDoneEvent["outcome"],
  action: OverlayCaptureAction
): PopupNotice | undefined => {
  if (outcome.truncated) {
    return {
      body: outcome.truncationReason,
      title: copy.capturedPartialPage,
      tone: "warning",
    };
  }
  if (outcome.fallbackNotice === undefined || action === "save") {
    return undefined;
  }
  return {
    title: outcome.fallbackNotice,
    tone: "info",
  };
};

const hudIsHovered = (): boolean =>
  document.querySelector(".v2-capture-hud")?.matches(":hover") === true;

const isCaptureEvent = (
  event: PopupEvent,
  captureId: CaptureId | undefined
): boolean =>
  captureId === undefined ||
  event.kind === "sessionInfo" ||
  event.kind === "overlayOpened" ||
  event.captureId === captureId;

type CaptureEvent = Extract<
  PopupEvent,
  { readonly kind: "captureStarted" | "done" | "failed" | "progress" }
>;

const openShortcutPage = async (): Promise<void> => {
  const kind: BrowserKind = detectBrowser(navigator.userAgent);
  const url =
    kind === "firefox" ? "about:addons" : "chrome://extensions/shortcuts";
  try {
    await browser.tabs.create({ url });
  } catch (error) {
    void error;
  } finally {
    window.close();
  }
};

const openExtensionDetails = async (): Promise<void> => {
  const { id } = browser.runtime;
  try {
    await browser.tabs.create({
      url: `chrome://extensions/?id=${encodeURIComponent(id)}`,
    });
  } catch (error) {
    void error;
  } finally {
    window.close();
  }
};

const start = async (): Promise<void> => {
  const startup = await loadStartup();
  const app = document.querySelector<HTMLElement>("#app");
  if (app === null) {
    throw new Error("The Lasso popup root is missing");
  }

  const [initial, setInitial] = createSignal<PopupInitialState>(
    initialFromStartup(startup)
  );
  const [capture, setCapture] = createSignal<PopupCaptureView | undefined>(
    undefined
  );
  const [closing, setClosing] = createSignal(false);
  const client = connectPopup({
    runtime: browser.runtime as unknown as RuntimeLike,
  });
  const receiver = createByteReceiver();
  let direct: DirectCapture | undefined;
  let lastRequest: DirectRequest = {
    action: "copy",
    mode: "visible",
  };
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let closeDeadlineMs = 0;
  let closeRemainingMs = DONE_HOLD_MS;
  let hudHovered = false;

  const clearCloseTimer = (): void => {
    if (closeTimer !== undefined) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
  };

  const clearExitTimer = (): void => {
    if (exitTimer !== undefined) {
      clearTimeout(exitTimer);
      exitTimer = undefined;
    }
  };

  const closePopup = (): void => {
    clearCloseTimer();
    if (closing()) {
      return;
    }
    setClosing(true);
    exitTimer = setTimeout(() => {
      exitTimer = undefined;
      window.close();
    }, CLOSE_EXIT_MS);
  };

  const scheduleClose = (): void => {
    clearCloseTimer();
    if (hudHovered || closing()) {
      return;
    }
    closeDeadlineMs = performance.now() + closeRemainingMs;
    closeTimer = setTimeout(() => {
      closeTimer = undefined;
      if (hudHovered || closing()) {
        return;
      }
      closePopup();
    }, closeRemainingMs);
  };

  const pauseClose = (): void => {
    if (closeTimer === undefined) {
      return;
    }
    closeRemainingMs = Math.max(0, closeDeadlineMs - performance.now());
    clearCloseTimer();
  };

  const handleHoverChange = (hovered: boolean): void => {
    hudHovered = hovered;
    if (hovered) {
      pauseClose();
      return;
    }
    if (capture()?.state === "done") {
      scheduleClose();
    }
  };

  const abortDirect = (reason: string): void => {
    clearCloseTimer();
    if (direct === undefined) {
      return;
    }
    direct.armed?.abort(reason);
    direct.controller.abort();
    direct = undefined;
  };

  const setRunning = (action: OverlayCaptureAction, label: string): void => {
    setCapture({ action, label, state: "running" });
  };

  const setFailure = (
    failure: CauseFailure,
    explanation: string,
    errorAction: "save" | "retry",
    copyRetry: boolean
  ): void => {
    setCapture({
      copyRetry,
      errorAction,
      errorExplanation: explanation,
      label: causeLabel(failure).headline,
      state: "error",
    });
  };

  const handleTransfer = (event: PopupTransferEvent): void => {
    const current = direct;
    if (current === undefined) {
      return;
    }
    if (
      current.captureId !== undefined &&
      current.captureId !== event.captureId
    ) {
      return;
    }
    current.captureId = event.captureId;
    current.slot.current = event.captureId;

    if (current.action === "copy") {
      if (current.armed === undefined || current.transferStarted) {
        return;
      }
      current.transferStarted = true;
      current.armed.beginTransfer(event.transferId, current.controller.signal);
      return;
    }

    const receiveSave = async (): Promise<void> => {
      try {
        const blob = await receiver.receive(client, {
          captureId: event.captureId,
          mime: event.mime,
          signal: current.controller.signal,
          transferId: event.transferId,
        });
        triggerAnchorDownload(blob, event.filename, document);
      } catch (error) {
        if (current.controller.signal.aborted) {
          return;
        }
        if (direct === current) {
          direct = undefined;
        }
        setFailure(
          { kind: "save-failed" },
          causeLabel({ kind: "save-failed" }).explanation,
          "retry",
          false
        );
        void error;
      }
    };
    current.savePromise = receiveSave();
  };

  const completeDone = (
    event: PopupDoneEvent,
    action: OverlayCaptureAction
  ): void => {
    const { outcome } = event;
    const notice = noticeForOutcome(outcome, action);
    setCapture({
      action,
      dimensions: formatDimensions(outcome.widthDev, outcome.heightDev),
      label: labelForOutcome(
        action,
        outcome.mime,
        outcome.parts,
        outcome.fallbackNotice
      ),
      ...(notice === undefined ? {} : { notice }),
      state: "done",
    });
    // A pointer already over the HUD never fires pointerenter, so seed the
    // hover pause from the live DOM like the overlay's done hold does.
    hudHovered = hudIsHovered();
    closeRemainingMs = DONE_HOLD_MS;
    scheduleClose();
  };

  const handleClipboardFailure = (): void => {
    setFailure(
      { kind: "clipboard-blocked" },
      causeLabel({ kind: "clipboard-blocked" }).explanation,
      "save",
      true
    );
  };

  const handleDone = (event: PopupDoneEvent): void => {
    const current = direct;
    const action = current?.action ?? lastRequest.action;

    if (
      current !== undefined &&
      current.action === "copy" &&
      current.armed !== undefined &&
      current.transferStarted
    ) {
      void current.armed.result.then((outcome) => {
        if (direct !== current) {
          return null;
        }
        direct = undefined;
        if (outcome.ok) {
          completeDone(event, action);
          return null;
        }
        handleClipboardFailure();
        return null;
      });
      return;
    }

    if (
      current !== undefined &&
      current.action === "save" &&
      current.savePromise !== undefined
    ) {
      void current.savePromise.then(() => {
        if (direct !== current) {
          return null;
        }
        direct = undefined;
        completeDone(event, action);
        return null;
      });
      return;
    }

    direct?.armed?.abort("Capture completed");
    direct = undefined;
    completeDone(event, action);
  };

  const handleFailed = (event: PopupFailedEvent): void => {
    const cause = causeLabel(event.failure);
    direct?.armed?.abort("Capture failed");
    direct?.controller.abort();
    direct = undefined;
    setFailure(
      event.failure,
      cause.explanation,
      cause.primaryAction === "try-again" ? "retry" : "save",
      event.canRetryCopy
    );
  };

  const handleCaptureEvent = (event: CaptureEvent): void => {
    const current = direct;
    if (event.kind === "captureStarted") {
      if (current !== undefined) {
        current.captureId = event.captureId;
        current.slot.current = event.captureId;
      }
      return;
    }
    if (event.kind === "progress") {
      current?.armed?.touchProgress();
      if (current !== undefined) {
        setRunning(current.action, formatProgressLabel(event, current.action));
      }
      return;
    }
    if (event.kind === "done") {
      handleDone(event);
      return;
    }
    handleFailed(event);
  };

  const handleEvent = (event: PopupEvent): void => {
    if (event.kind === "sessionInfo" || event.kind === "overlayOpened") {
      return;
    }
    if (!isCaptureEvent(event, direct?.captureId)) {
      return;
    }
    if (event.kind === "transfer") {
      handleTransfer(event);
      return;
    }
    handleCaptureEvent(event);
  };

  client.onEvent(handleEvent);
  client.onDisconnect(() => {
    if (direct !== undefined) {
      abortDirect("The background disconnected");
      setFailure(
        { kind: "interrupted" },
        causeLabel({ kind: "interrupted" }).explanation,
        "retry",
        false
      );
    }
  });

  const runDirect = async (
    mode: PopupDirectMode,
    action: OverlayCaptureAction
  ): Promise<void> => {
    const current = direct;
    if (current === undefined) {
      return;
    }
    if (startup.tabId === NO_TAB_ID) {
      abortDirect("No active tab");
      setFailure(
        { kind: "unknown" },
        causeLabel({ kind: "unknown" }).explanation,
        "retry",
        false
      );
      return;
    }

    try {
      const response = await client.request({
        action,
        delivery: action === "copy" ? "page-promise" : "background",
        kind: "directCapture",
        mode,
        tabId: startup.tabId,
      });
      if (direct !== current) {
        return;
      }
      current.captureId = response.captureId;
      current.slot.current = response.captureId;
    } catch (error) {
      if (direct !== current) {
        return;
      }
      abortDirect("The capture could not start");
      setFailure(
        { kind: "unknown" },
        error instanceof Error
          ? error.message
          : causeLabel({ kind: "unknown" }).explanation,
        "retry",
        false
      );
    }
  };

  const beginDirect = (
    mode: PopupDirectMode,
    action: OverlayCaptureAction
  ): void => {
    lastRequest = { action, mode };
    clearCloseTimer();
    abortDirect("A new capture replaced this one");
    const controller = new AbortController();
    const slot = { current: createCaptureId() };
    let armed: ArmedClipboard | undefined;

    if (action === "copy") {
      const result = armClipboard({
        clipboard: navigator.clipboard as unknown as ClipboardLike,
        get captureId() {
          return slot.current;
        },
        isSecureContext: window.isSecureContext,
        port: client,
        receiver,
      });
      if (result.status === "unavailable") {
        setFailure(
          { kind: "clipboard-unavailable" },
          causeLabel({ kind: "clipboard-unavailable" }).explanation,
          "save",
          false
        );
        return;
      }
      armed = result;
      void result.result.catch(() => null);
    }

    direct = {
      action,
      controller,
      mode,
      slot,
      transferStarted: false,
      ...(armed === undefined ? {} : { armed }),
    };
    setRunning(action, action === "copy" ? copy.capturing : copy.saving);
    void runDirect(mode, action);
  };

  const openOverlay = async (mode: PopupOverlayMode): Promise<void> => {
    if (startup.tabId === NO_TAB_ID) {
      return;
    }
    try {
      const result = await client.request({
        kind: "openOverlay",
        mode,
        tabId: startup.tabId,
      });
      if (!result.opened) {
        await swapToRestricted("styles-blocked");
        return;
      }
      window.close();
    } catch {
      await swapToRestricted();
    }
  };

  const swapToRestricted = async (
    fallback?: RestrictedReason
  ): Promise<void> => {
    let reason: RestrictedReason | undefined;
    try {
      const info = await client.request({
        kind: "getSessionInfo",
        tabId: startup.tabId,
      });
      reason = isRestrictedReason(info.restricted)
        ? info.restricted
        : undefined;
    } catch {
      reason = undefined;
    }

    if (reason === undefined) {
      reason =
        startup.classification.kind === "allowed"
          ? fallback
          : startup.classification.kind;
    }
    if (reason === undefined) {
      return;
    }

    setInitial((current) => ({
      ...current,
      directCaptureAllowed: startup.classification.directCaptureAllowed,
      mode: "restricted",
      restrictedReason: reason,
    }));
  };

  const handleMode = (mode: OverlayCaptureMode): void => {
    if (mode === "element") {
      void openOverlay("pick");
      return;
    }
    if (mode === "freestyle") {
      void openOverlay("freestyle");
      return;
    }
    // Full page needs the page session: the overlay locks the full-viewport
    // selection so Copy/Save run through the real page agent.
    if (mode === "fullpage") {
      void openOverlay("fullpage");
      return;
    }
    beginDirect(mode, "copy");
  };

  const handleDirectAction = (action: OverlayCaptureAction): void => {
    beginDirect("visible", action);
  };

  const handleFormatChange = (next: ImageFormat): void => {
    setInitial((current) => ({ ...current, format: next }));
    void formatSetting.setValue(next).catch(() => null);
  };

  const handleCancel = (): void => {
    abortDirect("Capture cancelled");
    setCapture(undefined);
    closePopup();
  };

  const handleDismiss = (): void => {
    abortDirect("Capture dismissed");
    setCapture(undefined);
  };

  const handleSave = (): void => {
    beginDirect(lastRequest.mode, "save");
  };

  const handleRetry = (): void => {
    beginDirect(lastRequest.mode, lastRequest.action);
  };

  const handleCopyRetry = (): void => {
    beginDirect(lastRequest.mode, "copy");
  };

  // The inline HUD advertises Esc, S, and C; keyboard access must match the
  // buttons exactly instead of relying on focus landing on them.
  const onKeyDown = (event: KeyboardEvent): void => {
    if (
      event.defaultPrevented ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      closing()
    ) {
      return;
    }
    const view = capture();
    if (view === undefined) {
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      if (view.state === "running") {
        handleCancel();
        return;
      }
      handleDismiss();
      return;
    }
    if (event.repeat) {
      return;
    }

    const key = event.key.toLowerCase();
    if (key === "s" && view.state === "error" && view.errorAction === "save") {
      event.preventDefault();
      handleSave();
      return;
    }
    if (key === "c" && view.state === "error" && view.copyRetry === true) {
      event.preventDefault();
      handleCopyRetry();
    }
  };
  window.addEventListener("keydown", onKeyDown);

  const onPageHide = (): void => {
    abortDirect("The popup closed");
    clearCloseTimer();
    clearExitTimer();
    window.removeEventListener("keydown", onKeyDown);
    void client.close();
  };
  window.addEventListener("pagehide", onPageHide);

  render(
    () => (
      <PopupApp
        capture={capture()}
        closing={closing()}
        initialState={initial()}
        onCaptureCancel={handleCancel}
        onCaptureCopyRetry={handleCopyRetry}
        onCaptureDismiss={handleDismiss}
        onCaptureHoverChange={handleHoverChange}
        onCaptureMode={handleMode}
        onCaptureRetry={handleRetry}
        onCaptureSave={handleSave}
        onDirectCapture={handleDirectAction}
        onFormatChange={handleFormatChange}
        onOpenExtensionDetails={() => {
          void openExtensionDetails();
        }}
        onSetShortcut={() => {
          void openShortcutPage();
        }}
      />
    ),
    app
  );
};

const main = async (): Promise<void> => {
  try {
    await start();
  } catch (error) {
    console.error(error);
  }
};

void main();
