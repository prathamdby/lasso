/**
 * Blob -> file transport for every browser (§5.1, §8.7, §8.8).
 *
 * The module is a stateless transport: the delivery lease owns the blob and
 * decides what to save, while this module only moves bytes to a file.
 *
 * - Chrome: the service worker asks a singleton offscreen document for an
 *   object URL, starts the download, and revokes the URL from
 *   `downloads.onChanged`. The offscreen document closes after 30 s without a
 *   live URL.
 * - Firefox: the background event page has a DOM, so the object URL and the
 *   download both live there.
 * - Safari: the encoded blob travels over the byte channel to the page or
 *   popup, which clicks an `<a download>` inside its closed shadow root.
 *
 * No module outside `protocol/` knows the offscreen wire format; the Blob
 * handoff is a typed function and only the returned object URL crosses here.
 */

import { browser } from "wxt/browser";

import type { Failure } from "../core/failure";
import type { Scope } from "../core/scope";
import type { ByteSender, RawChannel } from "../protocol/bytes";
import {
  MAX_TRANSFER_BYTES,
  createByteReceiver,
  createByteSender,
} from "../protocol/bytes";
import type { CaptureId } from "../protocol/envelope";
import {
  OFFSCREEN_URL,
  revokeOffscreenUrl,
  sendBlobToOffscreen,
} from "../protocol/offscreen";
import type { DownloadStrategy } from "./capabilities";

export const OFFSCREEN_IDLE_CLOSE_MS = 30_000;
export const ANCHOR_REVOKE_MS = 60_000;
export const SAVE_FAILED_CODE = "save-failed";

const IS_TEST = import.meta.env.MODE === "test";
const CAN_USE_OFFSCREEN =
  IS_TEST ||
  import.meta.env.BROWSER === "chrome" ||
  import.meta.env.BROWSER === "edge";
const CAN_USE_BACKGROUND_URL = IS_TEST || import.meta.env.BROWSER === "firefox";
const CAN_USE_PAGE_ANCHOR = IS_TEST || import.meta.env.BROWSER === "safari";

let DEFAULT_STRATEGY: DownloadStrategy = "page-anchor";
if (CAN_USE_BACKGROUND_URL) {
  DEFAULT_STRATEGY = "background-url";
} else if (CAN_USE_OFFSCREEN) {
  DEFAULT_STRATEGY = "offscreen";
}

const OFFSCREEN_JUSTIFICATION = "Create object URLs for screenshot downloads";
const DEFAULT_EXTENSION = "png";
const SINGLE_OFFSCREEN_PATTERN = /only a single offscreen document/iu;

const EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export type SaveOutcome =
  | { readonly ok: true; readonly downloadId?: number }
  | { readonly ok: false; readonly failure: Failure };

export interface DownloadDelta {
  readonly id: number;
  readonly state?: { readonly current?: string };
  readonly error?: { readonly current?: string };
}

export interface DownloadOptions {
  readonly url: string;
  readonly filename: string;
  readonly saveAs: boolean;
}

export interface DownloadsApi {
  readonly download: (options: DownloadOptions) => Promise<number>;
}

export interface RuntimeContextsApi {
  readonly getContexts?: (filter: {
    readonly contextTypes: readonly string[];
  }) => Promise<readonly unknown[]>;
}

export interface DownloadBrowser {
  readonly downloads?: DownloadsApi;
  readonly runtime?: RuntimeContextsApi;
}

export interface OffscreenApi {
  readonly createDocument: (options: {
    readonly reasons: readonly string[];
    readonly url: string;
    readonly justification: string;
  }) => Promise<void>;
  readonly closeDocument: () => Promise<void>;
  readonly hasDocument?: () => Promise<boolean>;
}

export interface OffscreenBrowser {
  readonly offscreen?: OffscreenApi;
}

export interface UrlObjectApi {
  readonly createObjectURL: (blob: Blob) => string;
  readonly revokeObjectURL: (url: string) => void;
}

export interface AnchorSaveRequest {
  readonly captureId: CaptureId;
  readonly transferId: string;
  readonly filename: string;
  readonly mime: string;
  readonly sizeBytes: number;
}

export interface BackgroundSaveTarget {
  readonly kind: "background";
}

/**
 * The receiving half of a Safari save. `announce` sends the page
 * `saveViaAnchor` op or the popup `transfer` event; the receiver starts its
 * byte receiver, then clicks the anchor and resolves when the download
 * started. The Blob itself always travels over `port`.
 */
export interface PageSaveTarget {
  readonly kind: "page";
  readonly port: RawChannel;
  readonly captureId: CaptureId;
  readonly announce: (request: AnchorSaveRequest) => unknown;
}

export type SaveTarget = BackgroundSaveTarget | PageSaveTarget;

export interface DownloadManagerDeps {
  /** Production passes `capabilities.downloads`. */
  readonly strategy?: DownloadStrategy;
  readonly browser?: DownloadBrowser;
  readonly offscreen?: OffscreenBrowser;
  readonly runtime?: RuntimeContextsApi;
  readonly urlApi?: UrlObjectApi;
  readonly sendBlobToOffscreen?: (blob: Blob) => Promise<string>;
  readonly revokeOffscreenUrl?: (url: string) => Promise<void>;
  readonly byteSender?: ByteSender;
  readonly makeTransferId?: () => string;
}

export interface DownloadManager {
  readonly saveBlob: (
    blob: Blob,
    filename: string,
    target: SaveTarget,
    signal?: AbortSignal
  ) => Promise<SaveOutcome>;
  /** Wired once at background module load (§8.8). */
  readonly handleDownloadChanged: (delta: DownloadDelta) => void;
  readonly dispose: () => void;
}

/** A download failure that the core taxonomy does not model yet. */
export class SaveFailedError extends Error {
  readonly code = SAVE_FAILED_CODE;

  constructor(reason: string) {
    super(reason);
    this.name = "SaveFailedError";
  }
}

export const isSaveFailed = (failure: Failure): boolean =>
  failure.kind === "unknown" && failure.cause instanceof SaveFailedError;

export const extensionForMime = (mime: string): string => {
  const normalized = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  return EXTENSION_BY_MIME[normalized] ?? DEFAULT_EXTENSION;
};

/**
 * Part names follow the actual encoded MIME type (I20) and the
 * `screenshot-2of3.jpg` shape from §8.5 (A8).
 */
export const filenameForPart = (
  index: number,
  total: number,
  mime: string
): string => {
  if (!Number.isInteger(total) || total < 1) {
    throw new RangeError("invalid total");
  }
  if (!Number.isInteger(index) || index < 0 || index >= total) {
    throw new RangeError("invalid index");
  }

  const extension = extensionForMime(mime);
  return total === 1
    ? `screenshot.${extension}`
    : `screenshot-${index + 1}of${total}.${extension}`;
};

const extensionBrowser = browser as unknown as
  | (DownloadBrowser & OffscreenBrowser)
  | undefined;

const reasonFor = (error: unknown): string => {
  if (error instanceof Error) {
    return error.name === "Error"
      ? error.message
      : `${error.name}: ${error.message}`;
  }
  return String(error);
};

const saveFailed = (reason: string): Failure => ({
  cause: new SaveFailedError(reason),
  kind: "unknown",
});

const failed = (error: unknown): SaveOutcome => ({
  failure: saveFailed(reasonFor(error)),
  ok: false,
});

const downloadsApi = (deps: DownloadManagerDeps): DownloadsApi | undefined =>
  deps.browser?.downloads ?? extensionBrowser?.downloads;

const offscreenApi = (deps: DownloadManagerDeps): OffscreenApi | undefined =>
  deps.offscreen?.offscreen ?? extensionBrowser?.offscreen;

const runtimeContextsApi = (
  deps: DownloadManagerDeps
): RuntimeContextsApi | undefined =>
  deps.runtime ?? (IS_TEST ? undefined : extensionBrowser?.runtime);

/**
 * True when the browser already hosts an offscreen document. A service-worker
 * restart leaves the document alive while this module's `offscreenOpen` flag
 * resets, so creation must check the browser before asking for a new one.
 */
const offscreenExists = async (
  deps: DownloadManagerDeps,
  offscreen: OffscreenApi
): Promise<boolean> => {
  const getContexts = runtimeContextsApi(deps)?.getContexts;
  if (getContexts !== undefined) {
    try {
      const contexts = await getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"],
      });
      if (contexts.length > 0) {
        return true;
      }
    } catch (error) {
      void error;
    }
  }
  if (typeof offscreen.hasDocument === "function") {
    try {
      return await offscreen.hasDocument();
    } catch (error) {
      void error;
    }
  }
  return false;
};

const canProbeOffscreen = (
  deps: DownloadManagerDeps,
  offscreen: OffscreenApi
): boolean =>
  runtimeContextsApi(deps)?.getContexts !== undefined ||
  typeof offscreen.hasDocument === "function";

const urlApiFromGlobals = (): UrlObjectApi | undefined => {
  const url = (
    globalThis as typeof globalThis & { readonly URL?: UrlObjectApi }
  ).URL;
  return url !== undefined &&
    typeof url.createObjectURL === "function" &&
    typeof url.revokeObjectURL === "function"
    ? url
    : undefined;
};

const urlApi = (deps: DownloadManagerDeps): UrlObjectApi | undefined =>
  deps.urlApi ?? urlApiFromGlobals();

const containerFor = (
  container: ShadowRoot | Document
): {
  readonly document: Document;
  readonly parent: Element | DocumentFragment;
} => {
  if ("body" in container) {
    return {
      document: container,
      parent: container.body ?? container.documentElement,
    };
  }
  return { document: container.ownerDocument, parent: container };
};

/**
 * Receiver half of a Safari save: create the anchor in the page's closed
 * shadow root (or popup document), click it, and revoke the object URL after
 * 60 s or when the overlay scope closes (§8.7).
 */
export const triggerAnchorDownload = (
  blob: Blob,
  filename: string,
  container: ShadowRoot | Document,
  scope?: Scope,
  revokeAfterMs: number = ANCHOR_REVOKE_MS
): void => {
  const api = urlApiFromGlobals();
  if (api === undefined) {
    return;
  }

  const { document, parent } = containerFor(container);
  const url = api.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";

  let revoked = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    anchor.remove();
    if (!revoked) {
      revoked = true;
      api.revokeObjectURL(url);
    }
  };

  parent.append(anchor);
  anchor.click();
  anchor.remove();
  timer = setTimeout(cleanup, revokeAfterMs);

  if (scope !== undefined) {
    try {
      scope.defer(cleanup, { label: "anchor-download" });
    } catch (error) {
      // Scope was already closed; `defer` disposed the value immediately.
      void error;
    }
  }
};

export interface ReceiveAnchorDownloadOptions {
  readonly port: RawChannel;
  readonly transferId: string;
  readonly captureId: CaptureId;
  readonly filename: string;
  readonly mime: string;
  readonly container: ShadowRoot | Document;
  readonly scope?: Scope;
  readonly signal?: AbortSignal;
}

/**
 * Receiving half of a Safari save: join the byte channel, then click the anchor
 * in the page's closed shadow root (or the popup document). Keeping the byte
 * receiver here leaves `protocol/bytes` out of the entrypoints that save.
 */
export const receiveAnchorDownload = async (
  options: ReceiveAnchorDownloadOptions
): Promise<void> => {
  const blob = await createByteReceiver().receive(options.port, {
    captureId: options.captureId,
    mime: options.mime,
    signal: options.signal ?? new AbortController().signal,
    transferId: options.transferId,
  });
  triggerAnchorDownload(
    blob,
    options.filename,
    options.container,
    options.scope
  );
};

interface PendingDownload {
  readonly kind: "background-url" | "offscreen";
  readonly url: string;
  readonly resolve: (outcome: SaveOutcome) => void;
}

export const createDownloadManager = (
  deps: DownloadManagerDeps = {}
): DownloadManager => {
  const strategy = deps.strategy ?? DEFAULT_STRATEGY;
  const activeOffscreenUrls = new Map<number, string>();
  const pendingById = new Map<number, PendingDownload>();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let creatingOffscreen: Promise<void> | undefined;
  let offscreenOpen = false;
  let disposed = false;

  const clearIdleTimer = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const closeOffscreen = async (): Promise<void> => {
    if (!(offscreenOpen && activeOffscreenUrls.size === 0)) {
      return;
    }
    offscreenOpen = false;
    const offscreen = offscreenApi(deps);
    if (offscreen !== undefined) {
      try {
        await offscreen.closeDocument();
      } catch (error) {
        void error;
      }
    }
  };

  const scheduleIdleClose = (): void => {
    clearIdleTimer();
    if (disposed || activeOffscreenUrls.size > 0 || !offscreenOpen) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      void closeOffscreen();
    }, OFFSCREEN_IDLE_CLOSE_MS);
  };

  const ensureOffscreen = async (): Promise<void> => {
    if (offscreenOpen) {
      return;
    }
    const pending = creatingOffscreen;
    if (pending !== undefined) {
      await pending;
      return;
    }

    const offscreen = offscreenApi(deps);
    if (offscreen === undefined) {
      throw new Error("no offscreen API");
    }

    if (
      canProbeOffscreen(deps, offscreen) &&
      (await offscreenExists(deps, offscreen))
    ) {
      offscreenOpen = true;
      return;
    }

    const creating = offscreen.createDocument({
      justification: OFFSCREEN_JUSTIFICATION,
      reasons: ["BLOBS"],
      url: OFFSCREEN_URL,
    });
    creatingOffscreen = creating;
    try {
      await creating;
      offscreenOpen = true;
    } catch (error) {
      // Another extension context may create the singleton between our check
      // and our request. Treat that race, or a document that appeared anyway,
      // as reuse instead of failing the save.
      if (
        SINGLE_OFFSCREEN_PATTERN.test(reasonFor(error)) ||
        (canProbeOffscreen(deps, offscreen) &&
          (await offscreenExists(deps, offscreen)))
      ) {
        offscreenOpen = true;
        return;
      }
      throw error;
    } finally {
      if (creatingOffscreen === creating) {
        creatingOffscreen = undefined;
      }
    }
  };

  const revokeOffscreen = (url: string): void => {
    const revoke = deps.revokeOffscreenUrl ?? revokeOffscreenUrl;
    void Promise.resolve(revoke(url)).catch(() => null);
  };

  const releasePending = (pending: PendingDownload): boolean => {
    if (pending.kind === "offscreen") {
      revokeOffscreen(pending.url);
      return true;
    }
    if (CAN_USE_BACKGROUND_URL) {
      try {
        urlApi(deps)?.revokeObjectURL(pending.url);
      } catch (error) {
        void error;
      }
    }
    return false;
  };

  const settlePending = (id: number, outcome: SaveOutcome): void => {
    const pending = pendingById.get(id);
    if (pending === undefined) {
      return;
    }
    pendingById.delete(id);
    if (releasePending(pending)) {
      activeOffscreenUrls.delete(id);
      scheduleIdleClose();
    }
    pending.resolve(outcome);
  };

  const saveOffscreen = async (
    blob: Blob,
    filename: string
  ): Promise<SaveOutcome> => {
    clearIdleTimer();
    const downloads = downloadsApi(deps);
    if (downloads === undefined) {
      return {
        failure: saveFailed("no downloads API"),
        ok: false,
      };
    }

    let url: string;
    try {
      await ensureOffscreen();
      const send = deps.sendBlobToOffscreen ?? sendBlobToOffscreen;
      url = await send(blob);
    } catch (error) {
      scheduleIdleClose();
      return failed(error);
    }

    let downloadId: number;
    try {
      downloadId = await downloads.download({ filename, saveAs: false, url });
    } catch (error) {
      revokeOffscreen(url);
      scheduleIdleClose();
      return failed(error);
    }

    activeOffscreenUrls.set(downloadId, url);
    const { promise, resolve } = Promise.withResolvers<SaveOutcome>();
    pendingById.set(downloadId, { kind: "offscreen", resolve, url });
    return await promise;
  };

  const saveBackgroundUrl = async (
    blob: Blob,
    filename: string
  ): Promise<SaveOutcome> => {
    const downloads = downloadsApi(deps);
    if (downloads === undefined) {
      return {
        failure: saveFailed("no downloads API"),
        ok: false,
      };
    }
    const api = urlApi(deps);
    if (api === undefined) {
      return {
        failure: saveFailed("no object URL API"),
        ok: false,
      };
    }

    let url: string;
    try {
      url = api.createObjectURL(blob);
    } catch (error) {
      return failed(error);
    }

    let downloadId: number;
    try {
      downloadId = await downloads.download({ filename, saveAs: false, url });
    } catch (error) {
      try {
        api.revokeObjectURL(url);
      } catch (revokeError) {
        void revokeError;
      }
      return failed(error);
    }

    const { promise, resolve } = Promise.withResolvers<SaveOutcome>();
    pendingById.set(downloadId, { kind: "background-url", resolve, url });
    return await promise;
  };

  const saveViaAnchor = async (
    blob: Blob,
    filename: string,
    target: SaveTarget,
    signal: AbortSignal | undefined
  ): Promise<SaveOutcome> => {
    if (target.kind !== "page") {
      return {
        failure: saveFailed("page target required"),
        ok: false,
      };
    }
    if (blob.size > MAX_TRANSFER_BYTES) {
      return {
        failure: {
          kind: "too-large",
          limitBytes: MAX_TRANSFER_BYTES,
          sizeBytes: blob.size,
        },
        ok: false,
      };
    }
    if (signal?.aborted === true) {
      return { failure: { kind: "cancelled" }, ok: false };
    }

    const transferId = (deps.makeTransferId ?? (() => crypto.randomUUID()))();
    const mime = blob.type.length > 0 ? blob.type : "image/png";
    const request: AnchorSaveRequest = {
      captureId: target.captureId,
      filename,
      mime,
      sizeBytes: blob.size,
      transferId,
    };

    let announcement: Promise<unknown>;
    try {
      announcement = Promise.resolve(target.announce(request));
    } catch (error) {
      announcement = Promise.reject(error);
    }
    announcement.catch(() => null);

    const sendSignal = signal ?? new AbortController().signal;
    try {
      const sender = deps.byteSender ?? createByteSender();
      await sender.send(target.port, {
        blob,
        captureId: target.captureId,
        signal: sendSignal,
        transferId,
      });
    } catch (error) {
      return sendSignal.aborted
        ? { failure: { kind: "cancelled" }, ok: false }
        : failed(error);
    }

    try {
      await announcement;
      return { ok: true };
    } catch (error) {
      return failed(error);
    }
  };

  const saveBlob = async (
    blob: Blob,
    filename: string,
    target: SaveTarget,
    signal?: AbortSignal
  ): Promise<SaveOutcome> => {
    if (signal?.aborted === true) {
      return { failure: { kind: "cancelled" }, ok: false };
    }
    if (strategy === "offscreen" && CAN_USE_OFFSCREEN) {
      return await saveOffscreen(blob, filename);
    }
    if (strategy === "background-url" && CAN_USE_BACKGROUND_URL) {
      return await saveBackgroundUrl(blob, filename);
    }
    if (CAN_USE_PAGE_ANCHOR) {
      return await saveViaAnchor(blob, filename, target, signal);
    }
    return {
      failure: saveFailed("unsupported strategy"),
      ok: false,
    };
  };

  const handleDownloadChanged = (delta: DownloadDelta): void => {
    const current = delta.state?.current;
    if (current === "complete") {
      settlePending(delta.id, { downloadId: delta.id, ok: true });
      return;
    }
    if (current === "interrupted") {
      settlePending(delta.id, {
        failure: saveFailed(
          `Download interrupted: ${delta.error?.current ?? "interrupted"}`
        ),
        ok: false,
      });
    }
  };

  const dispose = (): void => {
    disposed = true;
    clearIdleTimer();
    for (const [id, pending] of pendingById) {
      releasePending(pending);
      pending.resolve({ failure: saveFailed("disposed"), ok: false });
      pendingById.delete(id);
    }
    activeOffscreenUrls.clear();
    if (offscreenOpen) {
      offscreenOpen = false;
      const offscreen = offscreenApi(deps);
      if (offscreen !== undefined) {
        void offscreen.closeDocument().catch(() => null);
      }
    }
  };

  return { dispose, handleDownloadChanged, saveBlob };
};
