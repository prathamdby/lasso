/**
 * Framed byte channel (§8.7).
 *
 * Pixels only cross a runtime port here. Each frame carries base64 of at most
 * 4 MiB of raw bytes, at most two frames are unacked per transfer, and at most
 * two transfers run at once. Queued transfers abort with their run.
 *
 * No frame is built with bitwise operators. Base64 goes through `btoa` and
 * `atob` over bounded slices, so a 4 MiB frame never overflows the argument
 * stack and never needs a hand-written bit twiddler.
 */

import { iterate } from "../core/steps";
import type { CaptureId, WireEnvelope } from "./envelope";
import {
  ProtocolError,
  byteAbortEnvelope,
  byteAckEnvelope,
  byteFrameEnvelope,
} from "./envelope";

export const MAX_TRANSFER_BYTES = 256 * 1024 * 1024;
export const MAX_FRAME_RAW_BYTES = 4 * 1024 * 1024;
export const MAX_IN_FLIGHT_FRAMES = 2;
export const MAX_CONCURRENT_TRANSFERS = 2;
export const TRANSFER_STALL_MS = 15_000;

const BASE64_BUILD_CHUNK = 32_768;

export interface RawChannel {
  sendRaw: (message: unknown) => void;
  onRaw: (handler: (message: WireEnvelope) => void) => () => void;
}

export interface ByteSendRequest {
  readonly transferId: string;
  readonly captureId: CaptureId;
  readonly blob: Blob;
  readonly signal: AbortSignal;
}

export interface ByteReceiveRequest {
  readonly transferId: string;
  readonly captureId: CaptureId;
  readonly mime: string;
  readonly signal: AbortSignal;
}

export interface ByteSenderOptions {
  readonly maxConcurrent?: number;
  readonly chunkBytes?: number;
  readonly windowSize?: number;
}

export interface ByteSender {
  send: (port: RawChannel, request: ByteSendRequest) => Promise<void>;
}

export interface ByteReceiverOptions {
  readonly stallMs?: number;
}

export interface ByteReceiver {
  receive: (port: RawChannel, request: ByteReceiveRequest) => Promise<Blob>;
}

const checkOption = (value: number, minimum: number, maximum: number): void => {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new RangeError("bytes: option out of range");
  }
};

export const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let start = 0; start < bytes.length; start += BASE64_BUILD_CHUNK) {
    binary += String.fromCodePoint(
      ...bytes.subarray(start, start + BASE64_BUILD_CHUNK)
    );
  }
  return btoa(binary);
};

export const base64ToBytes = (data: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(data), (character) => character.codePointAt(0) ?? 0);

const abortError = (signal: AbortSignal): Error => {
  const { reason } = signal;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new ProtocolError("aborted", "aborted");
  error.name = "AbortError";
  return error;
};

const tooLargeError = (): ProtocolError =>
  new ProtocolError("too-large", "transfer too large");

const stalledError = (stallMs: number): ProtocolError =>
  new ProtocolError("stalled", `stalled ${stallMs}ms`);

const asError = (error: unknown): Error =>
  error instanceof Error
    ? error
    : new ProtocolError("failed", String(error), { cause: error });

/** `[seq, resolve, reject, timer]` */
type AckWaiter = readonly [
  seq: number,
  resolve: () => void,
  reject: (error: Error) => void,
  timer: ReturnType<typeof setTimeout>,
];

interface AckTracker {
  ack: (seq: number) => void;
  wait: (seq: number) => Promise<void>;
  fail: (error: Error) => void;
  close: () => void;
}

const createAckTracker = (stallMs: number): AckTracker => {
  const acked = new Set<number>();
  let waiter: AckWaiter | undefined;
  let failure: Error | undefined;

  const settle = (current: AckWaiter, error?: Error): void => {
    clearTimeout(current[3]);
    if (waiter === current) {
      waiter = undefined;
    }
    if (error === undefined) {
      current[1]();
    } else {
      current[2](error);
    }
  };

  return {
    ack(seq) {
      if (waiter?.[0] === seq) {
        settle(waiter);
      } else {
        acked.add(seq);
      }
    },
    close() {
      if (waiter !== undefined) {
        settle(waiter);
      }
      acked.clear();
    },
    fail(error) {
      failure = error;
      if (waiter !== undefined) {
        settle(waiter, error);
      }
    },
    wait(seq) {
      if (failure !== undefined) {
        return Promise.reject(failure);
      }
      if (acked.delete(seq)) {
        return Promise.resolve();
      }
      if (waiter !== undefined) {
        return Promise.reject(new ProtocolError("protocol", "busy"));
      }
      const { promise, reject, resolve } = Promise.withResolvers<undefined>();
      const current: AckWaiter = [
        seq,
        () => {
          resolve(undefined);
        },
        reject,
        setTimeout(() => {
          if (waiter === current) {
            waiter = undefined;
            current[2](stalledError(stallMs));
          }
        }, stallMs),
      ];
      waiter = current;
      return promise;
    },
  };
};

/** `[offset, seq, nextAck, inFlight, sentLast]` */
type SendState = readonly [
  offset: number,
  seq: number,
  nextAck: number,
  inFlight: number,
  sentLast: boolean,
];

const sendTransfer = async (
  port: RawChannel,
  request: ByteSendRequest,
  chunkBytes: number,
  windowSize: number
): Promise<void> => {
  const { blob, captureId, signal, transferId } = request;
  const tracker = createAckTracker(TRANSFER_STALL_MS);
  let remoteAborted = false;
  let failure: unknown;

  const offRaw = port.onRaw((message) => {
    if (
      (message.kind === "bytes-ack" || message.kind === "bytes-abort") &&
      message.transferId === transferId
    ) {
      if (message.kind === "bytes-ack") {
        tracker.ack(message.seq);
      } else {
        remoteAborted = true;
        tracker.fail(new ProtocolError("aborted", "remote abort"));
      }
    }
  });

  const onAbort = (): void => {
    tracker.fail(abortError(signal));
  };

  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) {
    onAbort();
  }

  const step = async (
    state: SendState,
    stepSignal: AbortSignal
  ): Promise<
    | { readonly done: true; readonly value: undefined }
    | { readonly done: false; readonly next: SendState }
  > => {
    const [offset, seq, nextAck, inFlight, sentLast] = state;
    if (sentLast && inFlight === 0) {
      return { done: true, value: undefined };
    }

    if (!sentLast && inFlight < windowSize) {
      const end = Math.min(offset + chunkBytes, blob.size);
      const chunk = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
      stepSignal.throwIfAborted();
      const last = offset + chunk.byteLength >= blob.size;
      port.sendRaw(
        byteFrameEnvelope({
          captureId,
          data: bytesToBase64(chunk),
          last,
          seq,
          transferId,
        })
      );
      return {
        done: false,
        next: [offset + chunk.byteLength, seq + 1, nextAck, inFlight + 1, last],
      };
    }

    if (inFlight > 0) {
      await tracker.wait(nextAck);
      return {
        done: false,
        next: [offset, seq, nextAck + 1, inFlight - 1, sentLast],
      };
    }

    return { done: true, value: undefined };
  };

  try {
    await iterate<SendState, undefined>([0, 0, 0, 0, false], step, signal);
  } catch (error) {
    failure = error;
  } finally {
    signal.removeEventListener("abort", onAbort);
    offRaw();
    tracker.close();
  }

  if (failure !== undefined && !remoteAborted) {
    try {
      port.sendRaw(byteAbortEnvelope(transferId, asError(failure).message));
    } catch {
      // The port is already gone.
    }
  }
  if (failure !== undefined) {
    throw asError(failure);
  }
};

export const createByteSender = (
  options: ByteSenderOptions = {}
): ByteSender => {
  const maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT_TRANSFERS;
  const chunkBytes = options.chunkBytes ?? MAX_FRAME_RAW_BYTES;
  const windowSize = options.windowSize ?? MAX_IN_FLIGHT_FRAMES;
  checkOption(maxConcurrent, 1, MAX_CONCURRENT_TRANSFERS);
  checkOption(chunkBytes, 1, MAX_FRAME_RAW_BYTES);
  checkOption(windowSize, 1, MAX_IN_FLIGHT_FRAMES);

  interface QueuedTransfer {
    readonly port: RawChannel;
    readonly request: ByteSendRequest;
    readonly resolve: () => void;
    readonly reject: (error: Error) => void;
    started: boolean;
    cleanup: () => void;
  }

  const queue: QueuedTransfer[] = [];
  let activeCount = 0;

  const start = (item: QueuedTransfer): void => {
    item.started = true;
    item.cleanup();
    activeCount += 1;
    void (async () => {
      try {
        await sendTransfer(item.port, item.request, chunkBytes, windowSize);
        item.resolve();
      } catch (error) {
        item.reject(asError(error));
      } finally {
        activeCount -= 1;
        pump();
      }
    })();
  };

  const pump = (): void => {
    if (activeCount >= maxConcurrent) {
      return;
    }
    const next = queue.shift();
    if (next === undefined) {
      return;
    }
    if (next.request.signal.aborted) {
      next.cleanup();
      next.reject(abortError(next.request.signal));
      pump();
      return;
    }
    start(next);
    pump();
  };

  const enqueue = (
    port: RawChannel,
    request: ByteSendRequest
  ): Promise<void> => {
    const { promise, reject, resolve } = Promise.withResolvers<undefined>();
    const item: QueuedTransfer = {
      cleanup: () => {
        request.signal.removeEventListener("abort", onAbort);
      },
      port,
      reject,
      request,
      resolve: () => {
        resolve(undefined);
      },
      started: false,
    };
    const onAbort = (): void => {
      if (item.started) {
        return;
      }
      const index = queue.indexOf(item);
      if (index !== -1) {
        queue.splice(index, 1);
      }
      item.cleanup();
      item.reject(abortError(request.signal));
      pump();
    };
    request.signal.addEventListener("abort", onAbort, { once: true });
    if (activeCount < maxConcurrent) {
      start(item);
    } else {
      queue.push(item);
    }
    return promise;
  };

  return {
    send: (port, request) => {
      if (request.blob.size > MAX_TRANSFER_BYTES) {
        return Promise.reject(tooLargeError());
      }
      if (request.signal.aborted) {
        return Promise.reject(abortError(request.signal));
      }
      return enqueue(port, request);
    },
  };
};

const receiveTransfer = (
  port: RawChannel,
  request: ByteReceiveRequest,
  stallMs: number
): Promise<Blob> => {
  const { promise, reject, resolve } = Promise.withResolvers<Blob>();
  const { captureId, mime, signal, transferId } = request;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let expectedSeq = 0;
  let totalBytes = 0;
  let settled = false;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let offRaw: (() => void) | undefined;

  const clearStall = (): void => {
    if (stallTimer !== undefined) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
    }
  };

  const cleanup = (): void => {
    clearStall();
    offRaw?.();
    offRaw = undefined;
    signal.removeEventListener("abort", onAbort);
  };

  const settle = (error?: Error, notifySender = false): void => {
    if (settled) {
      return;
    }
    settled = true;
    cleanup();
    if (error === undefined) {
      const blob = new Blob(parts, { type: mime });
      parts.length = 0;
      resolve(blob);
      return;
    }
    if (notifySender) {
      try {
        port.sendRaw(byteAbortEnvelope(transferId, error.message));
      } catch {
        // The port is already gone.
      }
    }
    reject(error);
  };

  const armStall = (): void => {
    clearStall();
    stallTimer = setTimeout(() => {
      settle(stalledError(stallMs), true);
    }, stallMs);
  };

  const onAbort = (): void => {
    settle(abortError(signal), true);
  };

  const sendAck = (seq: number): boolean => {
    try {
      port.sendRaw(byteAckEnvelope(transferId, seq));
      return true;
    } catch (error) {
      settle(
        new ProtocolError("disconnected", "disconnected", { cause: error }),
        false
      );
      return false;
    }
  };

  const onRaw = (message: WireEnvelope): void => {
    if (
      (message.kind !== "bytes-frame" && message.kind !== "bytes-abort") ||
      settled ||
      message.transferId !== transferId
    ) {
      return;
    }
    if (message.kind === "bytes-abort") {
      settle(new ProtocolError("aborted", "sender abort"), false);
      return;
    }
    if (message.captureId !== captureId) {
      settle(new ProtocolError("invalid", "capture"), true);
      return;
    }
    const { seq } = message;
    if (seq < expectedSeq) {
      sendAck(seq);
      return;
    }
    if (seq > expectedSeq) {
      settle(new ProtocolError("invalid", "sequence"), true);
      return;
    }

    let chunk: Uint8Array<ArrayBuffer>;
    try {
      chunk = base64ToBytes(message.data);
    } catch (error) {
      settle(new ProtocolError("invalid", "base64", { cause: error }), true);
      return;
    }
    if (chunk.byteLength > MAX_FRAME_RAW_BYTES) {
      settle(new ProtocolError("invalid", "frame size"), true);
      return;
    }
    const nextTotal = totalBytes + chunk.byteLength;
    if (nextTotal > MAX_TRANSFER_BYTES) {
      settle(tooLargeError(), true);
      return;
    }

    expectedSeq = seq + 1;
    totalBytes = nextTotal;
    parts.push(chunk);
    armStall();
    if (sendAck(seq) && message.last) {
      settle();
    }
  };

  if (signal.aborted) {
    settle(abortError(signal), false);
    return promise;
  }

  offRaw = port.onRaw(onRaw);
  signal.addEventListener("abort", onAbort, { once: true });
  armStall();
  return promise;
};

export const createByteReceiver = (
  options: ByteReceiverOptions = {}
): ByteReceiver => {
  const stallMs = options.stallMs ?? TRANSFER_STALL_MS;
  if (!Number.isFinite(stallMs) || stallMs <= 0) {
    throw new RangeError("bytes: stallMs");
  }
  return {
    receive: (port, request) => receiveTransfer(port, request, stallMs),
  };
};
