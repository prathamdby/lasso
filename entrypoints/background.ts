/**
 * Background entrypoint (Level 5 wiring only).
 *
 * Every listener is registered synchronously at module load (§8.8): the
 * command, the session and popup channel acceptors, tab activation and
 * removal, and `downloads.onChanged` where the browser has it. The listeners
 * translate browser events into typed calls on the coordinator, the injector,
 * and the action badge; no capture, protocol, or storage rule lives here.
 */

import { browser } from "wxt/browser";
import { defineBackground } from "wxt/utils/define-background";

import { createCoordinator } from "../src/capture/coordinator";
import type { Coordinator } from "../src/capture/coordinator";
import { createActionStatus } from "../src/platform/action-status";
import type { ActionStatus } from "../src/platform/action-status";
import { getCapabilities } from "../src/platform/capabilities";
import type { Capabilities } from "../src/platform/capabilities";
import type {
  ClipboardTransferRequest,
  ClipboardWriteOutcome,
} from "../src/platform/clipboard";
import type { DownloadDelta, DownloadManager } from "../src/platform/downloads";
import {
  createDownloadManager,
  filenameForPart,
} from "../src/platform/downloads";
import { ensureOverlay } from "../src/platform/injector";
import { createBrowserPixelBackend } from "../src/platform/pixels";
import { acceptPopups, acceptSessions } from "../src/protocol/channel";
import type {
  PageSession,
  PopupSession,
  RuntimeLike,
} from "../src/protocol/channel";
import type { DocumentNonce } from "../src/protocol/envelope";
import { PROTOCOL_VERSION, eventEnvelope } from "../src/protocol/envelope";
import type {
  CaptureFormat,
  CaptureJob,
  CopyOutcomeCommand,
  OverlayStartMode,
  PopupCommand,
  PopupEvent,
  SessionCommand,
  SessionEvent,
  SessionInfo,
  SessionInfoState,
} from "../src/protocol/ops";
import {
  formatSetting,
  insetSetting,
  migrateLegacySettings,
} from "../src/settings";

const OPEN_PREVIEW_COMMAND = "open-preview";

interface BackgroundServices {
  readonly a: ActionStatus;
  readonly c: Capabilities;
  readonly o: Coordinator;
  readonly d: DownloadManager;
}

const quietly = (run: () => void): boolean => {
  try {
    run();
    return true;
  } catch {
    return false;
  }
};

const outcomeOf = (send: () => void): ClipboardWriteOutcome =>
  quietly(send) ? { ok: true } : { kind: "interrupted", ok: false };

const readFormat = (): Promise<CaptureFormat> =>
  formatSetting.getValue().catch(() => "png");

const readInsetPx = (): Promise<number> =>
  insetSetting.getValue().catch(() => 0);

const readWindowId = (tabId: number): Promise<number> =>
  browser.tabs
    .get(tabId)
    .then((tab) => tab.windowId)
    .catch(() => 0);

const trySendSessionEvent = (
  session: PageSession,
  event: SessionEvent
): boolean => session.connected && quietly(() => session.sendEvent(event));

const trySendPopupEvent = (popup: PopupSession, event: PopupEvent): void => {
  quietly(() => popup.sendEvent(event));
};

const clipboardOutcomeFor = (
  command: CopyOutcomeCommand
): ClipboardWriteOutcome => {
  if (command.outcome === "written") {
    return { ok: true };
  }
  return command.reason === undefined
    ? { kind: command.outcome, ok: false }
    : { kind: command.outcome, ok: false, reason: command.reason };
};

interface ClipboardAnnouncer {
  readonly announce: (
    session: PageSession,
    request: ClipboardTransferRequest
  ) => Promise<ClipboardWriteOutcome>;
  readonly record: (command: CopyOutcomeCommand) => boolean;
}

/**
 * Arms one page-promise clipboard write. The overlay owns the real
 * `navigator.clipboard.write` call, so its `copyOutcome` command is the only
 * trustworthy answer; a closed session resolves as interrupted instead of
 * leaving the delivery suspended.
 */
const createClipboardAnnouncer = (): ClipboardAnnouncer => {
  const pending = new Map<string, (outcome: ClipboardWriteOutcome) => void>();

  const announce = (
    session: PageSession,
    request: ClipboardTransferRequest
  ): Promise<ClipboardWriteOutcome> => {
    const { promise, resolve } = Promise.withResolvers<ClipboardWriteOutcome>();
    let onAbort: (() => void) | undefined;

    const cleanup = (): void => {
      pending.delete(request.transferId);
      if (onAbort !== undefined) {
        session.scope.signal.removeEventListener("abort", onAbort);
        onAbort = undefined;
      }
    };

    const settle = (outcome: ClipboardWriteOutcome): void => {
      cleanup();
      resolve(outcome);
    };

    pending.set(request.transferId, settle);
    onAbort = () => {
      settle({ kind: "interrupted", ok: false, reason: "Session closed" });
    };
    if (session.scope.signal.aborted) {
      onAbort();
      return promise;
    }
    session.scope.signal.addEventListener("abort", onAbort, { once: true });

    try {
      session.sendRaw(
        eventEnvelope({
          captureId: request.captureId,
          kind: "transfer",
          mime: request.mime,
          sizeBytes: request.sizeBytes,
          transferId: request.transferId,
        })
      );
    } catch (error) {
      settle({
        kind: "interrupted",
        ok: false,
        reason: error instanceof Error ? error.message : "Session disconnected",
      });
    }
    return promise;
  };

  const record = (command: CopyOutcomeCommand): boolean => {
    const settle = pending.get(command.transferId);
    if (settle === undefined) {
      return false;
    }
    settle(clipboardOutcomeFor(command));
    return true;
  };

  return { announce, record };
};

const announceClipboardToPopup = (
  popup: PopupSession,
  request: ClipboardTransferRequest
): ClipboardWriteOutcome =>
  outcomeOf(() => {
    popup.sendEvent({
      captureId: request.captureId,
      filename: filenameForPart(0, 1, request.mime),
      kind: "transfer",
      mime: request.mime,
      sizeBytes: request.sizeBytes,
      transferId: request.transferId,
    });
  });

export default defineBackground({
  main() {
    const sessionsByTab = new Map<number, PageSession>();
    const expectedNonces = new Map<number, DocumentNonce>();
    const restrictedTabs = new Map<number, string>();
    const pendingPreviews = new Map<number, OverlayStartMode>();
    const clipboardAnnouncer = createClipboardAnnouncer();

    const runtime = browser.runtime as unknown as RuntimeLike;
    const storageReady = migrateLegacySettings().catch(() => null);

    let services: BackgroundServices | undefined;
    let startingServices: Promise<BackgroundServices> | undefined;

    const bootServices = async (): Promise<BackgroundServices> => {
      await storageReady;
      const capabilities = await getCapabilities();
      const downloads = createDownloadManager({
        strategy: capabilities.downloads,
      });
      const actionStatus = createActionStatus();
      const coordinator = createCoordinator({
        actionStatus,
        announceClipboard: clipboardAnnouncer.announce,
        capabilities,
        downloads,
        pixels: createBrowserPixelBackend(),
      });
      const created: BackgroundServices = {
        a: actionStatus,
        c: capabilities,
        d: downloads,
        o: coordinator,
      };
      services = created;
      return created;
    };

    const getServices = (): Promise<BackgroundServices> =>
      Promise.resolve(
        services ??
          (startingServices ??= bootServices().finally(() => {
            startingServices = undefined;
          }))
      );

    const openOverlayFor = async (
      tabId: number,
      current: BackgroundServices
    ) => {
      const result = await ensureOverlay(tabId, {
        browserKind: current.c.browser,
        hasLiveSession: (id) => {
          const session = sessionsByTab.get(id);
          return session?.connected === true ? session.nonce : undefined;
        },
      });
      if (result.ok) {
        expectedNonces.set(tabId, result.nonce as DocumentNonce);
        restrictedTabs.delete(tabId);
        return result;
      }
      // No overlay can hold this tab open, so do not keep a nonce that would
      // reject the next successful injection.
      expectedNonces.delete(tabId);
      restrictedTabs.set(tabId, result.reason);
      return result;
    };

    const requestPreview = (
      tabId: number,
      mode: OverlayStartMode = "preview"
    ): void => {
      const session = sessionsByTab.get(tabId);
      if (
        session === undefined ||
        !trySendSessionEvent(session, { kind: "openPreview", mode })
      ) {
        pendingPreviews.set(tabId, mode);
      }
    };

    const openPreviewForActiveTab = async (): Promise<void> => {
      const current = await getServices();
      const tabId = await browser.tabs
        .query({ active: true, currentWindow: true })
        .then(([tab]) => tab?.id ?? -1)
        .catch(() => -1);
      if (tabId < 0) {
        return;
      }
      try {
        const result = await openOverlayFor(tabId, current);
        if (!result.ok) {
          current.a.flag(tabId, {
            kind: "restricted",
            reason: result.reason,
          });
          return;
        }
        requestPreview(tabId);
      } catch (error) {
        current.a.flag(tabId, { cause: error, kind: "unknown" });
      }
    };

    const sendWelcome = async (
      session: PageSession,
      current: BackgroundServices
    ): Promise<void> => {
      const [format, insetPx, shortcutLabel] = await Promise.all([
        readFormat(),
        readInsetPx(),
        browser.commands
          .getAll()
          .then(
            (commands) =>
              commands
                .find((entry) => entry.name === OPEN_PREVIEW_COMMAND)
                ?.shortcut?.trim() ?? ""
          )
          .catch(() => ""),
      ]);
      if (!session.connected || sessionsByTab.get(session.tabId) !== session) {
        return;
      }
      const welcomed = trySendSessionEvent(session, {
        clipboardStrategy: current.c.clipboard,
        downloadsStrategy: current.c.downloads,
        format,
        insetPx,
        kind: "welcome",
        shortcutLabel,
      });
      const pendingMode = pendingPreviews.get(session.tabId);
      if (welcomed && pendingMode !== undefined) {
        pendingPreviews.delete(session.tabId);
        trySendSessionEvent(session, {
          kind: "openPreview",
          mode: pendingMode,
        });
      }
    };

    const handleSessionCommand = async (
      session: PageSession,
      command: SessionCommand
    ): Promise<unknown> => {
      const current = await getServices();
      switch (command.kind) {
        case "cancel": {
          return {
            cancelled: await current.o.cancel(command.captureId),
          };
        }
        case "copyOutcome": {
          return { recorded: clipboardAnnouncer.record(command) };
        }
        case "copyRecovered": {
          const result = await current.o.copyRecovered(command.captureId, {
            announce: (request) =>
              clipboardAnnouncer.announce(session, request),
            captureId: command.captureId,
            port: session,
          });
          return { started: result.status !== "gone" };
        }
        case "dismissRecovery": {
          return {
            dismissed: await current.o.dismissRecovery(command.captureId),
          };
        }
        case "hello": {
          return { protocol: PROTOCOL_VERSION };
        }
        case "hold": {
          return { held: current.o.touchHold(command.captureId) };
        }
        case "saveRecovered": {
          const result = await current.o.saveRecovered(command.captureId);
          return { outcome: result.status === "done" ? "saved" : "gone" };
        }
        case "start": {
          const [format, windowId] = await Promise.all([
            readFormat(),
            readWindowId(session.tabId),
          ]);
          const result = await current.o.start(session, command.job, {
            delivery: command.delivery,
            format,
            windowId,
          });
          return { captureId: result.captureId };
        }
        default: {
          return null;
        }
      }
    };

    const handleSession = (session: PageSession): void => {
      sessionsByTab.set(session.tabId, session);
      expectedNonces.set(session.tabId, session.nonce);
      restrictedTabs.delete(session.tabId);
      const stop = session.onCommand((command) =>
        handleSessionCommand(session, command)
      );
      quietly(() => session.scope.defer(stop));
      void getServices()
        .then((current) => sendWelcome(session, current))
        .catch(() => null);
    };

    const handleSessionClosed = (session: PageSession): void => {
      const { nonce, tabId } = session;
      if (sessionsByTab.get(tabId) === session) {
        sessionsByTab.delete(tabId);
      }
      if (expectedNonces.get(tabId) === nonce) {
        expectedNonces.delete(tabId);
        pendingPreviews.delete(tabId);
      }
      const current = services;
      if (current !== undefined) {
        void current.o.onSessionDisconnected(tabId, nonce).catch(() => null);
      }
    };

    const readSessionInfo = async (tabId: number): Promise<SessionInfo> => {
      const [format, insetPx] = await Promise.all([
        readFormat(),
        readInsetPx(),
      ]);
      const session = sessionsByTab.get(tabId);
      const expected = expectedNonces.get(tabId);
      let overlay: SessionInfoState = "none";
      if (session !== undefined) {
        overlay = "live";
      } else if (expected !== undefined) {
        overlay = "stale";
      }
      const restricted = restrictedTabs.get(tabId);
      return {
        format,
        insetPx,
        overlay,
        tabId,
        ...(session === undefined ? {} : { nonce: session.nonce }),
        ...(restricted === undefined ? {} : { restricted }),
      };
    };

    const handlePopupCommand = async (
      popup: PopupSession,
      command: PopupCommand
    ): Promise<unknown> => {
      const current = await getServices();
      switch (command.kind) {
        case "directCapture": {
          const [format, windowId] = await Promise.all([
            readFormat(),
            readWindowId(command.tabId),
          ]);
          const job: CaptureJob = {
            action: command.action,
            mode: command.mode,
          };
          const result = await current.o.startDirect({
            announceClipboard: (request) =>
              announceClipboardToPopup(popup, request),
            announceSave: (request) => {
              trySendPopupEvent(popup, {
                captureId: request.captureId,
                filename: request.filename,
                kind: "transfer",
                mime: request.mime,
                sizeBytes: request.sizeBytes,
                transferId: request.transferId,
              });
            },
            delivery: command.delivery,
            emit: (event) => trySendPopupEvent(popup, event),
            format,
            job,
            port: popup,
            signal: popup.scope.signal,
            tabId: command.tabId,
            windowId,
          });
          return { captureId: result.captureId };
        }
        case "getSessionInfo": {
          return await readSessionInfo(command.tabId);
        }
        case "openOverlay": {
          const result = await openOverlayFor(command.tabId, current);
          if (!result.ok) {
            return { opened: false };
          }
          requestPreview(command.tabId, command.mode ?? "preview");
          return {
            nonce: result.nonce as DocumentNonce,
            opened: true,
          };
        }
        default: {
          return null;
        }
      }
    };

    // §8.8: every listener below is registered synchronously, before any await.
    browser.commands.onCommand.addListener((command) => {
      if (command === OPEN_PREVIEW_COMMAND) {
        void openPreviewForActiveTab().catch(() => null);
      }
    });

    acceptSessions({
      expectedNonce: (tabId) => expectedNonces.get(tabId),
      onSession: handleSession,
      onSessionClosed: handleSessionClosed,
      runtime,
    });

    acceptPopups(
      (popup) => {
        const stop = popup.onCommand((command) =>
          handlePopupCommand(popup, command)
        );
        quietly(() => popup.scope.defer(stop));
      },
      { runtime }
    );

    browser.tabs.onActivated.addListener(({ tabId, windowId }) => {
      const current = services;
      if (current !== undefined) {
        void current.o.onTabActivated({ tabId, windowId }).catch(() => null);
      }
    });

    browser.tabs.onRemoved.addListener((tabId) => {
      sessionsByTab.delete(tabId);
      expectedNonces.delete(tabId);
      restrictedTabs.delete(tabId);
      pendingPreviews.delete(tabId);
      void services?.o.onTabRemoved(tabId).catch(() => null);
    });

    // Safari omits the downloads API entirely, so both the namespace and the
    // event are optional here (§7.2, §8.7).
    browser.downloads?.onChanged?.addListener((delta: DownloadDelta) => {
      services?.d.handleDownloadChanged(delta);
    });

    // Start the one-time migration and capability probe now; the first event
    // still awaits the same promise rather than racing it.
    void getServices().catch(() => null);
  },
  type: "module",
});
