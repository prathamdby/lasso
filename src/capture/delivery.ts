/**
 * Delivery lifetime: the lease, the commit point, the clipboard or download
 * attempt, the outcome, recovery, and release (I22, §5.1, §8.6, §8.8).
 *
 * `deliver` retains the encoded output before it touches the clipboard or the
 * downloads API. The lease lives in a `DeliveryScope` sibling to the capture
 * run, because an error hold outlives the run that produced the pixels (§9.2).
 * Every terminal path funnels through one idempotent release.
 */

import type { Failure } from "../core/failure";
import { FailureError } from "../core/failure";
import type { Scope } from "../core/scope";
import { sequence } from "../core/steps";
import type { ClipboardStrategy } from "../platform/capabilities";
import type {
  ClipboardDeps,
  ClipboardTarget,
  ClipboardWriteOutcome,
} from "../platform/clipboard";
import { MAX_CLIPBOARD_BYTES, writeImage } from "../platform/clipboard";
import type {
  DownloadManager,
  SaveOutcome,
  SaveTarget,
} from "../platform/downloads";
import { filenameForPart } from "../platform/downloads";
import type { CaptureId } from "../protocol/envelope";
import type { CaptureAction, CaptureDelivery } from "../protocol/ops";

/** The §8.6 lease cap: an error HUD may hold the encoded output this long. */
export const LEASE_TTL_MS = 10 * 60 * 1000;

const COPY_MIME = "image/png";
const BACKGROUND_SAVE_TARGET: SaveTarget = { kind: "background" };

/**
 * Structural shape of `EncodedOutput`. It is repeated instead of imported so
 * the delivery module stays independent of the image pipeline (the §6
 * uses-hierarchy has no `delivery -> encode` edge).
 */
export interface DeliveryPart {
  readonly blob: Blob;
  readonly mime: string;
  readonly width: number;
  readonly height: number;
}

export interface DeliveryOutput {
  readonly parts: readonly DeliveryPart[];
  readonly mime: string;
  readonly width: number;
  readonly height: number;
  readonly relabeledFrom?: string;
  readonly fallbackNotice?: string;
  readonly truncated?: boolean;
  readonly truncationReason?: string;
}

/** Where a copy or save attempt may send bytes for this capture. */
export interface DeliveryTarget {
  readonly clipboard?: ClipboardTarget;
  readonly save?: SaveTarget;
}

export interface DeliverySummary {
  readonly action: CaptureAction;
  readonly mime: string;
  readonly parts: number;
  readonly width: number;
  readonly height: number;
  readonly fallbackNotice?: string;
  readonly truncated?: boolean;
  readonly truncationReason?: string;
}

export type DeliveryOutcome =
  | { readonly status: "done"; readonly summary: DeliverySummary }
  | {
      readonly status: "failed";
      readonly failure: Failure;
      readonly recoverable: boolean;
      readonly canRetryCopy: boolean;
    };

export type RecoveryResult =
  | { readonly status: "gone" }
  | { readonly status: "done"; readonly summary: DeliverySummary }
  | { readonly status: "failed"; readonly failure: Failure };

export interface DeliveryHandle {
  readonly outcome: DeliveryOutcome;
  readonly committed: boolean;
  readonly released: () => boolean;
  readonly saveRecovered: (
    target: SaveTarget,
    signal?: AbortSignal
  ) => Promise<RecoveryResult>;
  readonly copyRecovered: (
    target: ClipboardTarget,
    signal?: AbortSignal
  ) => Promise<RecoveryResult>;
  readonly release: () => Promise<void>;
}

export interface DeliverOptions {
  readonly encoded: DeliveryOutput;
  readonly action: CaptureAction;
  readonly deliveryMode: CaptureDelivery;
  readonly strategy: ClipboardStrategy;
  readonly target: DeliveryTarget;
  readonly downloads: DownloadManager;
  readonly sessionScope: Scope;
  readonly onLeaseRelease?: () => void;
  readonly now?: () => number;
  readonly leaseTtlMs?: number;
  readonly signal?: AbortSignal;
  readonly clipboardDeps?: ClipboardDeps;
}

export interface DeliveryRegistry {
  readonly get: (captureId: CaptureId) => DeliveryHandle | undefined;
  readonly set: (captureId: CaptureId, handle: DeliveryHandle) => void;
  readonly saveRecovered: (
    captureId: CaptureId,
    target: SaveTarget,
    signal?: AbortSignal
  ) => Promise<RecoveryResult>;
  readonly copyRecovered: (
    captureId: CaptureId,
    target: ClipboardTarget,
    signal?: AbortSignal
  ) => Promise<RecoveryResult>;
  readonly dismiss: (captureId: CaptureId) => Promise<boolean>;
  readonly clear: () => Promise<void>;
}

/** `e` encoded, `x` expiry, `h` release hook, `r` released, `t` timer. */
interface LeaseState {
  e: DeliveryOutput | undefined;
  readonly x: number;
  readonly h: (() => void) | undefined;
  r: boolean;
  t: ReturnType<typeof setTimeout> | undefined;
}

type Attempt =
  | { readonly ok: true; readonly s: DeliverySummary }
  | { readonly ok: false; readonly f: Failure };

const summaryFor = (
  action: CaptureAction,
  encoded: DeliveryOutput,
  mime: string,
  parts: number,
  width: number,
  height: number
): DeliverySummary => ({
  action,
  height,
  mime,
  parts,
  width,
  ...(encoded.fallbackNotice === undefined
    ? {}
    : { fallbackNotice: encoded.fallbackNotice }),
  ...(encoded.truncated === undefined ? {} : { truncated: encoded.truncated }),
  ...(encoded.truncationReason === undefined
    ? {}
    : { truncationReason: encoded.truncationReason }),
});

const saveSummaryFor = (encoded: DeliveryOutput): DeliverySummary =>
  summaryFor(
    "save",
    encoded,
    encoded.mime,
    encoded.parts.length,
    encoded.width,
    encoded.height
  );

const copySummaryFor = (
  encoded: DeliveryOutput,
  part: DeliveryPart
): DeliverySummary =>
  summaryFor("copy", encoded, COPY_MIME, 1, part.width, part.height);

const clipboardFailure = (
  outcome: Exclude<ClipboardWriteOutcome, { readonly ok: true }>,
  sizeBytes: number
): Failure => {
  if (outcome.kind === "too-large") {
    return { kind: "too-large", limitBytes: MAX_CLIPBOARD_BYTES, sizeBytes };
  }
  return outcome.reason === undefined
    ? { kind: "clipboard-blocked" }
    : { kind: "clipboard-blocked", reason: outcome.reason };
};

const failureFrom = (error: unknown, signal: AbortSignal): Failure => {
  if (error instanceof FailureError) {
    return error.failure;
  }
  if (signal.aborted) {
    return { kind: "cancelled" };
  }
  return { cause: error, kind: "unknown" };
};

const isAborted = (signal: AbortSignal | undefined): boolean =>
  signal?.aborted === true;

const failed = (
  failure: Failure,
  recoverable = false,
  canRetryCopy = false
): DeliveryOutcome => ({
  canRetryCopy,
  failure,
  recoverable,
  status: "failed",
});

const saveParts = async (
  encoded: DeliveryOutput,
  target: SaveTarget,
  downloads: DownloadManager,
  signal: AbortSignal
): Promise<readonly SaveOutcome[]> =>
  await sequence(
    encoded.parts,
    async (part, index, stepSignal) => {
      const outcome = await downloads.saveBlob(
        part.blob,
        filenameForPart(index, encoded.parts.length, encoded.mime),
        target,
        stepSignal
      );
      if (!outcome.ok) {
        throw new FailureError(outcome.failure);
      }
      return outcome;
    },
    signal
  );

/**
 * Retains `encoded` and performs the first delivery attempt. The returned
 * handle owns the lease until one of its terminal paths releases it.
 */
export const deliver = async (
  options: DeliverOptions
): Promise<DeliveryHandle> => {
  const { action, deliveryMode, downloads, encoded, sessionScope, strategy } =
    options;

  if (encoded.parts.length === 0) {
    throw new RangeError("No encoded parts");
  }
  if (sessionScope.signal.aborted) {
    const { reason } = sessionScope.signal;
    throw reason instanceof Error ? reason : new Error("Aborted");
  }

  const ttlMs = options.leaseTtlMs ?? LEASE_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError("Invalid lease TTL");
  }
  const now = options.now ?? Date.now;
  const deliveryScope = sessionScope.child();
  let committed = false;

  const lease: LeaseState = {
    e: encoded,
    h: options.onLeaseRelease,
    r: false,
    t: undefined,
    x: now() + ttlMs,
  };

  const releaseLease = (): void => {
    if (lease.r) {
      return;
    }
    lease.r = true;
    if (lease.t !== undefined) {
      clearTimeout(lease.t);
      lease.t = undefined;
    }
    lease.e = undefined;
    try {
      lease.h?.();
    } catch (error) {
      void error;
    }
  };

  try {
    deliveryScope.defer(releaseLease);
  } catch (error) {
    releaseLease();
    throw error;
  }

  const release = async (): Promise<void> => {
    await deliveryScope.close();
    releaseLease();
  };

  lease.t = setTimeout(() => {
    lease.t = undefined;
    releaseLease();
    void deliveryScope.close();
  }, ttlMs);

  const leaseExpired = (): boolean => {
    if (!lease.r && now() >= lease.x) {
      releaseLease();
      void deliveryScope.close();
    }
    return lease.r;
  };

  const saveInto = async (
    retained: DeliveryOutput,
    target: SaveTarget,
    signal: AbortSignal
  ): Promise<Attempt> => {
    try {
      await saveParts(retained, target, downloads, signal);
      const summary = saveSummaryFor(retained);
      await release();
      return { ok: true, s: summary };
    } catch (error) {
      return { f: failureFrom(error, signal), ok: false };
    }
  };

  const copyInto = async (
    retained: DeliveryOutput,
    part: DeliveryPart,
    target: ClipboardTarget | undefined,
    signal: AbortSignal | undefined,
    fallback: AbortSignal
  ): Promise<Attempt> => {
    try {
      const write = await writeImage(
        part.blob,
        strategy,
        target,
        signal,
        options.clipboardDeps ?? {}
      );
      if (!write.ok) {
        return {
          f: isAborted(signal)
            ? { kind: "cancelled" }
            : clipboardFailure(write, part.blob.size),
          ok: false,
        };
      }
      const summary = copySummaryFor(retained, part);
      await release();
      return { ok: true, s: summary };
    } catch (error) {
      return { f: failureFrom(error, signal ?? fallback), ok: false };
    }
  };

  const recover = async (
    copy: boolean,
    target: ClipboardTarget | SaveTarget,
    signal?: AbortSignal
  ): Promise<RecoveryResult> => {
    if (leaseExpired()) {
      return { status: "gone" };
    }
    const retained = lease.e;
    if (retained === undefined) {
      return { status: "gone" };
    }

    if (!copy) {
      committed = true;
      const attempt = await saveInto(
        retained,
        target as SaveTarget,
        signal ?? deliveryScope.signal
      );
      return attempt.ok
        ? { status: "done", summary: attempt.s }
        : { status: "failed", failure: attempt.f };
    }

    const [part] = retained.parts;
    if (part === undefined) {
      return { status: "gone" };
    }
    if (retained.mime !== COPY_MIME) {
      return {
        status: "failed",
        failure: {
          actual: retained.mime,
          expected: COPY_MIME,
          kind: "encode-mismatch",
        },
      };
    }

    committed = true;
    const attempt = await copyInto(
      retained,
      part,
      target as ClipboardTarget,
      signal ?? deliveryScope.signal,
      deliveryScope.signal
    );
    return attempt.ok
      ? { status: "done", summary: attempt.s }
      : { status: "failed", failure: attempt.f };
  };

  const first = async (copy: boolean): Promise<DeliveryOutcome> => {
    if (copy) {
      const [part] = encoded.parts;
      if (part === undefined) {
        throw new RangeError("No encoded parts");
      }
      if (encoded.mime !== COPY_MIME) {
        await release();
        return failed({
          actual: encoded.mime,
          expected: COPY_MIME,
          kind: "encode-mismatch",
        });
      }
      if (deliveryMode === "recover") {
        return failed(
          { kind: "clipboard-blocked", reason: "Insecure context" },
          true
        );
      }
      if (isAborted(options.signal)) {
        await release();
        return failed({ kind: "cancelled" });
      }

      committed = true;
      const attempt = await copyInto(
        encoded,
        part,
        options.target.clipboard,
        options.signal,
        deliveryScope.signal
      );
      return attempt.ok
        ? { status: "done", summary: attempt.s }
        : failed(attempt.f, !lease.r, strategy === "page-promise");
    }

    if (isAborted(options.signal)) {
      await release();
      return failed({ kind: "cancelled" });
    }

    committed = true;
    const attempt = await saveInto(
      encoded,
      options.target.save ?? BACKGROUND_SAVE_TARGET,
      options.signal ?? deliveryScope.signal
    );
    return attempt.ok
      ? { status: "done", summary: attempt.s }
      : failed(attempt.f, !lease.r && attempt.f.kind !== "cancelled");
  };

  const outcome = await first(action === "copy");

  return {
    get committed(): boolean {
      return committed;
    },
    copyRecovered: (target, signal) => recover(true, target, signal),
    outcome,
    release,
    released: () => lease.r,
    saveRecovered: (target, signal) => recover(false, target, signal),
  };
};

/**
 * CaptureId -> live lease. A missing id is exactly the post-SW-restart case:
 * the bytes died with the service worker, so recovery reports `gone` (§8.6).
 */
export const createDeliveryRegistry = (): DeliveryRegistry => {
  const handles = new Map<CaptureId, DeliveryHandle>();

  const recover = async (
    captureId: CaptureId,
    attempt: (handle: DeliveryHandle) => Promise<RecoveryResult>
  ): Promise<RecoveryResult> => {
    const handle = handles.get(captureId);
    if (handle === undefined) {
      return { status: "gone" };
    }
    const result = await attempt(handle);
    if (result.status !== "failed") {
      handles.delete(captureId);
    }
    return result;
  };

  return {
    clear: async () => {
      const owned = [...handles.values()];
      handles.clear();
      await Promise.all(owned.map((handle) => handle.release()));
    },
    copyRecovered: async (captureId, target, signal) =>
      await recover(captureId, (handle) =>
        handle.copyRecovered(target, signal)
      ),
    dismiss: async (captureId) => {
      const handle = handles.get(captureId);
      if (handle === undefined) {
        return false;
      }
      handles.delete(captureId);
      await handle.release();
      return true;
    },
    get: (captureId) => handles.get(captureId),
    saveRecovered: async (captureId, target, signal) =>
      await recover(captureId, (handle) =>
        handle.saveRecovered(target, signal)
      ),
    set: (captureId, handle) => {
      handles.set(captureId, handle);
    },
  };
};
