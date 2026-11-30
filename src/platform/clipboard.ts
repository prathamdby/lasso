/**
 * Focus-safe clipboard transport (§5, §8.6).
 *
 * The background half chooses the context that writes the clipboard. Chrome's
 * service worker and Firefox's event page write in the background; older
 * Chromium and Safari arm a `ClipboardItem` promise synchronously inside the
 * click handler and receive the PNG later over the byte channel.
 *
 * The page half is not a fixed total timeout. A six-minute stitch stays armed
 * while progress keeps arriving (10 s liveness), then switches to the byte
 * transfer's 15 s stall guard. Every terminal event rejects the armed promise
 * and settles the reported outcome, so the HUD never hangs.
 */

import { browser } from "wxt/browser";

import type { ByteReceiver, ByteSender, RawChannel } from "../protocol/bytes";
import { createByteReceiver, createByteSender } from "../protocol/bytes";
import type { CaptureId } from "../protocol/envelope";
import { ProtocolError } from "../protocol/envelope";
import type { ClipboardStrategy } from "./capabilities";

export const LIVENESS_MS = 10_000;
export const TRANSFER_STALL_MS = 15_000;
export const MAX_CLIPBOARD_BYTES = 256 * 1024 * 1024;

const IS_TEST = import.meta.env.MODE === "test";
const CAN_USE_SW_NAVIGATOR = IS_TEST || import.meta.env.BROWSER !== "safari";
const CAN_USE_FIREFOX = IS_TEST || import.meta.env.BROWSER === "firefox";

export type ClipboardFailureKind = "blocked" | "too-large" | "interrupted";

export type ClipboardWriteOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly kind: ClipboardFailureKind;
      readonly reason?: string;
    };

export type ClipboardItemConstructorLike = new (
  items: Readonly<Record<string, Blob | Promise<Blob>>>
) => unknown;

export interface ClipboardLike {
  readonly write: (items: readonly unknown[]) => Promise<void>;
}

export interface BrowserClipboardApi {
  readonly setImageData?: (
    imageData: ArrayBuffer,
    imageType: "png" | "jpeg"
  ) => Promise<void>;
}

export interface ClipboardDeps {
  readonly navigatorClipboard?: ClipboardLike;
  readonly clipboardItem?: ClipboardItemConstructorLike;
  readonly browserClipboard?: BrowserClipboardApi;
  readonly byteSender?: ByteSender;
  readonly makeTransferId?: () => string;
}

export interface ClipboardTransferRequest {
  readonly captureId: CaptureId;
  readonly transferId: string;
  readonly mime: string;
  readonly sizeBytes: number;
}

/**
 * The receiving half of the page-promise strategy. `announce` tells the page
 * or popup that a transfer is coming; the receiver arms its byte channel and
 * resolves with the clipboard outcome (its `ArmedClipboard.result`).
 */
export interface ClipboardTarget {
  readonly port: RawChannel;
  readonly captureId: CaptureId;
  readonly announce: (
    request: ClipboardTransferRequest
  ) => ClipboardWriteOutcome | Promise<ClipboardWriteOutcome>;
}

export interface ArmClipboardOptions {
  readonly captureId: CaptureId;
  readonly port: RawChannel;
  readonly isSecureContext: boolean;
  readonly clipboard?: ClipboardLike;
  readonly receiver?: ByteReceiver;
  readonly livenessMs?: number;
  readonly stallMs?: number;
  readonly maxBytes?: number;
}

export interface ArmedClipboard {
  readonly status: "armed";
  readonly result: Promise<ClipboardWriteOutcome>;
  readonly touchProgress: () => void;
  readonly beginTransfer: (transferId: string, signal: AbortSignal) => void;
  readonly abort: (reason: string) => void;
  readonly settle: (blob: Blob) => void;
}

export interface UnavailableClipboard {
  readonly status: "unavailable";
  readonly reason: "insecure-context" | "missing-api";
}

export type ArmClipboardResult = ArmedClipboard | UnavailableClipboard;

/** The error used to reject the Blob promise held by `ClipboardItem`. */
export class ClipboardWriteError extends Error {
  override readonly name = "ClipboardWriteError";
}

const reasonFor = (error: unknown): string => {
  if (error instanceof Error) {
    return error.name === "Error"
      ? error.message
      : `${error.name}: ${error.message}`;
  }
  return String(error);
};

const failure = (
  kind: ClipboardFailureKind,
  reason?: string
): ClipboardWriteOutcome =>
  reason === undefined ? { kind, ok: false } : { kind, ok: false, reason };

const extensionBrowser = browser as unknown as
  | { readonly clipboard?: BrowserClipboardApi }
  | undefined;

const navigatorClipboard = (): ClipboardLike | undefined =>
  (
    globalThis as typeof globalThis & {
      readonly navigator?: { readonly clipboard?: ClipboardLike };
    }
  ).navigator?.clipboard;

const clipboardItem = (): ClipboardItemConstructorLike | undefined => {
  const candidate = (
    globalThis as typeof globalThis & { readonly ClipboardItem?: unknown }
  ).ClipboardItem;
  return typeof candidate === "function"
    ? (candidate as ClipboardItemConstructorLike)
    : undefined;
};

const reasonFromSignal = (signal: AbortSignal): string => {
  const { reason } = signal;
  if (reason instanceof Error) {
    return reason.message.length > 0
      ? reason.message
      : "Clipboard transfer aborted";
  }
  return typeof reason === "string" ? reason : "Clipboard transfer aborted";
};

const writeViaPage = async (
  blob: Blob,
  target: ClipboardTarget | undefined,
  signal: AbortSignal | undefined,
  deps: ClipboardDeps
): Promise<ClipboardWriteOutcome> => {
  if (target === undefined) {
    return failure("blocked", "no page target");
  }
  if (signal?.aborted === true) {
    return failure("interrupted", "aborted");
  }
  const sender = deps.byteSender ?? createByteSender();
  const transferId = (deps.makeTransferId ?? (() => crypto.randomUUID()))();
  const request: ClipboardTransferRequest = {
    captureId: target.captureId,
    mime: "image/png",
    sizeBytes: blob.size,
    transferId,
  };
  let announcement: Promise<ClipboardWriteOutcome>;
  try {
    announcement = Promise.resolve(target.announce(request));
  } catch (error) {
    announcement = Promise.reject(error);
  }
  announcement.catch(() => null);
  const sendSignal = signal ?? new AbortController().signal;
  try {
    await sender.send(target.port, {
      blob,
      captureId: target.captureId,
      signal: sendSignal,
      transferId,
    });
  } catch (error) {
    return failure(
      "interrupted",
      sendSignal.aborted ? reasonFromSignal(sendSignal) : reasonFor(error)
    );
  }
  try {
    return await announcement;
  } catch (error) {
    return failure("blocked", reasonFor(error));
  }
};

/**
 * Background half. The PNG never leaves the background for `sw-navigator` and
 * `firefox-image-data`; `page-promise` streams it to the receiving document.
 */
export const writeImage = async (
  blob: Blob,
  strategy: ClipboardStrategy,
  target?: ClipboardTarget,
  signal?: AbortSignal,
  deps: ClipboardDeps = {}
): Promise<ClipboardWriteOutcome> => {
  if (blob.size > MAX_CLIPBOARD_BYTES) {
    return failure(
      "too-large",
      `${blob.size} bytes exceeds the ${MAX_CLIPBOARD_BYTES} byte clipboard limit`
    );
  }
  if (signal?.aborted === true) {
    return failure("interrupted", "Clipboard write aborted");
  }

  if (strategy === "sw-navigator" && CAN_USE_SW_NAVIGATOR) {
    const clipboard = deps.navigatorClipboard ?? navigatorClipboard();
    const Item = deps.clipboardItem ?? clipboardItem();
    if (typeof clipboard?.write !== "function" || Item === undefined) {
      return failure("blocked", "no Clipboard API");
    }
    try {
      await clipboard.write([new Item({ "image/png": blob })]);
      return { ok: true };
    } catch (error) {
      return failure("blocked", reasonFor(error));
    }
  }

  if (strategy === "firefox-image-data" && CAN_USE_FIREFOX) {
    const clipboard = deps.browserClipboard ?? extensionBrowser?.clipboard;
    if (typeof clipboard?.setImageData !== "function") {
      return failure("blocked", "no Firefox clipboard API");
    }
    try {
      await clipboard.setImageData(await blob.arrayBuffer(), "png");
      return { ok: true };
    } catch (error) {
      return failure("blocked", reasonFor(error));
    }
  }

  return await writeViaPage(blob, target, signal, deps);
};

/**
 * Page / popup half. Must be called synchronously from the click or keydown
 * handler: `clipboard.write` is invoked before this function returns, so the
 * user activation is still valid when the Blob arrives minutes later.
 */
export const armClipboard = (
  options: ArmClipboardOptions
): ArmClipboardResult => {
  if (!options.isSecureContext) {
    return { reason: "insecure-context", status: "unavailable" };
  }

  const { clipboard } = options;
  if (typeof clipboard?.write !== "function") {
    return { reason: "missing-api", status: "unavailable" };
  }

  const Item = clipboardItem();
  if (Item === undefined) {
    return { reason: "missing-api", status: "unavailable" };
  }

  const livenessMs = options.livenessMs ?? LIVENESS_MS;
  const stallMs = options.stallMs ?? TRANSFER_STALL_MS;
  const maxBytes = options.maxBytes ?? MAX_CLIPBOARD_BYTES;
  const result = Promise.withResolvers<ClipboardWriteOutcome>();
  const blobDeferred = Promise.withResolvers<Blob>();
  const controller = new AbortController();
  // The receiver (or a synchronous `clipboard.write` throw) may reject the
  // item before anyone awaits it; the outcome promise carries the failure.
  blobDeferred.promise.catch(() => null);

  let settled = false;
  let blobSettled = false;
  let transferStarted = false;
  let writeSucceeded = false;
  let livenessTimer: ReturnType<typeof setTimeout> | undefined;
  let externalSignal: AbortSignal | undefined;
  let onExternalAbort: (() => void) | undefined;

  const clearLiveness = (): void => {
    if (livenessTimer !== undefined) {
      clearTimeout(livenessTimer);
      livenessTimer = undefined;
    }
  };

  const clearExternal = (): void => {
    if (externalSignal !== undefined && onExternalAbort !== undefined) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
    externalSignal = undefined;
    onExternalAbort = undefined;
  };

  const finish = (outcome: ClipboardWriteOutcome): void => {
    if (settled) {
      return;
    }
    settled = true;
    clearLiveness();
    clearExternal();
    result.resolve(outcome);
  };

  const rejectBlob = (reason: string): void => {
    if (blobSettled) {
      return;
    }
    blobSettled = true;
    blobDeferred.reject(new ClipboardWriteError(reason));
  };

  const fail = (outcome: ClipboardWriteOutcome, reason: string): void => {
    if (settled) {
      return;
    }
    rejectBlob(reason);
    controller.abort(new ClipboardWriteError(reason));
    finish(outcome);
  };

  const maybeComplete = (): void => {
    if (blobSettled && writeSucceeded) {
      finish({ ok: true });
    }
  };

  const armLiveness = (): void => {
    clearLiveness();
    if (settled || transferStarted) {
      return;
    }
    livenessTimer = setTimeout(() => {
      livenessTimer = undefined;
      fail(
        failure("interrupted", `No clipboard progress for ${livenessMs}ms`),
        `The clipboard write stalled for ${livenessMs}ms`
      );
    }, livenessMs);
  };

  const touchProgress = (): void => {
    if (!settled && !transferStarted) {
      armLiveness();
    }
  };

  const abort = (reason: string): void => {
    fail(failure("interrupted", reason), reason);
  };

  const settle = (blob: Blob): void => {
    if (settled || blobSettled) {
      return;
    }
    if (blob.size > maxBytes) {
      blobSettled = true;
      blobDeferred.reject(
        new ClipboardWriteError(
          `${blob.size} bytes exceeds the ${maxBytes} byte clipboard limit`
        )
      );
      finish(failure("too-large", "The clipboard image is too large"));
      return;
    }
    clearLiveness();
    blobSettled = true;
    blobDeferred.resolve(blob);
    maybeComplete();
  };

  const beginTransfer = (transferId: string, signal: AbortSignal): void => {
    if (settled || transferStarted || blobSettled) {
      return;
    }
    transferStarted = true;
    clearLiveness();

    if (signal.aborted) {
      abort(reasonFromSignal(signal));
      return;
    }

    externalSignal = signal;
    onExternalAbort = (): void => {
      abort(reasonFromSignal(signal));
    };
    signal.addEventListener("abort", onExternalAbort, { once: true });

    const receiver = options.receiver ?? createByteReceiver({ stallMs });
    const receive = async (): Promise<void> => {
      try {
        settle(
          await receiver.receive(options.port, {
            captureId: options.captureId,
            mime: "image/png",
            signal: controller.signal,
            transferId,
          })
        );
      } catch (error) {
        if (settled) {
          return;
        }
        const reason = reasonFor(error);
        const tooLarge =
          error instanceof ProtocolError && error.code === "too-large";
        fail(failure(tooLarge ? "too-large" : "interrupted", reason), reason);
      }
    };
    void receive();
  };

  const failWrite = (error: unknown): void => {
    if (settled) {
      return;
    }
    const reason = reasonFor(error);
    rejectBlob(reason);
    finish(failure("blocked", reason));
  };

  const startWrite = (): void => {
    let writing: Promise<void>;
    try {
      writing = Promise.resolve(
        clipboard.write([new Item({ "image/png": blobDeferred.promise })])
      );
    } catch (error) {
      failWrite(error);
      armLiveness();
      return;
    }
    const completeWrite = async (): Promise<void> => {
      try {
        await writing;
        writeSucceeded = true;
        maybeComplete();
      } catch (error) {
        failWrite(error);
      }
    };
    void completeWrite();
  };

  startWrite();
  armLiveness();

  return {
    abort,
    beginTransfer,
    result: result.promise,
    settle,
    status: "armed",
    touchProgress,
  };
};
