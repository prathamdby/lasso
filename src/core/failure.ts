/**
 * Failure taxonomy for captures.
 *
 * The union is the single source of truth for what can go wrong. Fallback and
 * recovery policy live here so callers never switch on failure strings.
 */

export const FAILURE_KINDS = [
  "cancelled",
  "engine-declined",
  "restricted",
  "clipboard-blocked",
  "too-large",
  "tab-changed",
  "sw-interrupted",
  "zoom-changed",
  "encode-mismatch",
  "nothing-captured",
  "busy",
  "unknown",
] as const;

export type FailureKind = (typeof FAILURE_KINDS)[number];

export type Recovery = "save-png" | "try-again" | "copy-and-save" | "none";

interface FailureBase<K extends string> {
  readonly kind: K;
}

interface Reasoned {
  readonly reason: string;
}

interface OptionalReason {
  readonly reason?: string;
}

interface OptionalSize {
  readonly sizeBytes?: number;
  readonly limitBytes?: number;
}

interface OptionalTextMismatch {
  readonly expected?: string;
  readonly actual?: string;
}

interface OptionalNumberMismatch {
  readonly expected?: number;
  readonly actual?: number;
}

export type Failure =
  | FailureBase<"cancelled">
  | (FailureBase<"engine-declined"> & Reasoned)
  | (FailureBase<"restricted"> & OptionalReason)
  | (FailureBase<"clipboard-blocked"> & OptionalReason)
  | (FailureBase<"too-large"> & OptionalSize)
  | FailureBase<"tab-changed">
  | FailureBase<"sw-interrupted">
  | (FailureBase<"zoom-changed"> & OptionalNumberMismatch)
  | (FailureBase<"encode-mismatch"> & OptionalTextMismatch)
  | FailureBase<"nothing-captured">
  | FailureBase<"busy">
  | (FailureBase<"unknown"> & { readonly cause?: unknown });

const RECOVERY_BY_KIND: Readonly<Record<FailureKind, Recovery>> = {
  cancelled: "none",
  "engine-declined": "try-again",
  restricted: "none",
  "clipboard-blocked": "copy-and-save",
  "too-large": "save-png",
  "tab-changed": "try-again",
  "sw-interrupted": "try-again",
  "zoom-changed": "try-again",
  "encode-mismatch": "try-again",
  "nothing-captured": "try-again",
  busy: "none",
  unknown: "try-again",
};

const LABEL_BY_KIND: Readonly<Record<FailureKind, string>> = {
  cancelled: "Capture cancelled",
  "engine-declined": "Capture engine declined",
  restricted: "Restricted page",
  "clipboard-blocked": "Clipboard blocked",
  "too-large": "Image too large",
  "tab-changed": "Tab changed",
  "sw-interrupted": "Capture interrupted",
  "zoom-changed": "Page zoom changed",
  "encode-mismatch": "Encoder returned a different format",
  "nothing-captured": "Nothing was captured",
  busy: "A capture is already running",
  unknown: "Capture failed",
};

export const declined = (reason: string): Failure => ({
  kind: "engine-declined",
  reason,
});

export const isFallbackAllowed = (failure: Failure): boolean =>
  failure.kind === "engine-declined";

export const recoveryFor = (failure: Failure): Recovery =>
  RECOVERY_BY_KIND[failure.kind];

const failureMessage = (failure: Failure): string => {
  const label = LABEL_BY_KIND[failure.kind];
  if (failure.kind === "engine-declined") {
    return `${label}: ${failure.reason}`;
  }
  if (
    (failure.kind === "restricted" || failure.kind === "clipboard-blocked") &&
    failure.reason !== undefined
  ) {
    return `${label}: ${failure.reason}`;
  }
  if (
    failure.kind === "encode-mismatch" &&
    failure.expected !== undefined &&
    failure.actual !== undefined
  ) {
    return `${label}: expected ${failure.expected}, got ${failure.actual}`;
  }
  if (
    failure.kind === "zoom-changed" &&
    failure.expected !== undefined &&
    failure.actual !== undefined
  ) {
    return `${label}: expected ${failure.expected}, got ${failure.actual}`;
  }
  if (
    failure.kind === "too-large" &&
    failure.sizeBytes !== undefined &&
    failure.limitBytes !== undefined
  ) {
    return `${label}: ${failure.sizeBytes} bytes exceeds ${failure.limitBytes}`;
  }
  return label;
};

export class FailureError extends Error {
  readonly failure: Failure;
  override readonly name = "FailureError";

  constructor(failure: Failure) {
    super(failureMessage(failure));
    this.failure = failure;
    if (failure.kind === "unknown" && failure.cause !== undefined) {
      this.cause = failure.cause;
    }
  }
}
