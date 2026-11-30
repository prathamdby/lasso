import { describe, expect, it } from "vitest";

import {
  declined,
  FAILURE_KINDS,
  FailureError,
  isFallbackAllowed,
  recoveryFor,
} from "../../src/core/failure";
import type { Failure, Recovery } from "../../src/core/failure";

const cancelledFailure: Failure = { kind: "cancelled" };
const declinedFailure = declined("1x1 placeholder");
const restrictedFailure: Failure = {
  kind: "restricted",
  reason: "system page",
};
const clipboardFailure: Failure = {
  kind: "clipboard-blocked",
  reason: "insecure context",
};
const tooLargeFailure: Failure = {
  kind: "too-large",
  sizeBytes: 300_000_000,
  limitBytes: 268_435_456,
};
const tabChangedFailure: Failure = { kind: "tab-changed" };
const swInterruptedFailure: Failure = { kind: "sw-interrupted" };
const zoomChangedFailure: Failure = {
  kind: "zoom-changed",
  expected: 1,
  actual: 1.1,
};
const encodeMismatchFailure: Failure = {
  kind: "encode-mismatch",
  expected: "image/png",
  actual: "image/jpeg",
};
const nothingCapturedFailure: Failure = { kind: "nothing-captured" };
const busyFailure: Failure = { kind: "busy" };
const unknownFailure: Failure = {
  kind: "unknown",
  cause: new Error("socket closed"),
};

const failures: readonly Failure[] = [
  cancelledFailure,
  declinedFailure,
  restrictedFailure,
  clipboardFailure,
  tooLargeFailure,
  tabChangedFailure,
  swInterruptedFailure,
  zoomChangedFailure,
  encodeMismatchFailure,
  nothingCapturedFailure,
  busyFailure,
  unknownFailure,
];

interface RecoveryCase {
  readonly name: string;
  readonly failure: Failure;
  readonly recovery: Recovery;
}

const recoveryCases: readonly RecoveryCase[] = [
  { failure: cancelledFailure, name: "cancelled", recovery: "none" },
  { failure: declinedFailure, name: "engine-declined", recovery: "try-again" },
  { failure: restrictedFailure, name: "restricted", recovery: "none" },
  {
    failure: clipboardFailure,
    name: "clipboard-blocked",
    recovery: "copy-and-save",
  },
  { failure: tooLargeFailure, name: "too-large", recovery: "save-png" },
  { failure: tabChangedFailure, name: "tab-changed", recovery: "try-again" },
  {
    failure: swInterruptedFailure,
    name: "sw-interrupted",
    recovery: "try-again",
  },
  { failure: zoomChangedFailure, name: "zoom-changed", recovery: "try-again" },
  {
    failure: encodeMismatchFailure,
    name: "encode-mismatch",
    recovery: "try-again",
  },
  {
    failure: nothingCapturedFailure,
    name: "nothing-captured",
    recovery: "try-again",
  },
  { failure: busyFailure, name: "busy", recovery: "none" },
  { failure: unknownFailure, name: "unknown", recovery: "try-again" },
];

describe("core/failure", () => {
  it("declines an engine with a reason", () => {
    const failure = declined("placeholder image");

    expect(failure).toStrictEqual({
      kind: "engine-declined",
      reason: "placeholder image",
    });
  });

  it("covers every failure kind", () => {
    expect(failures.map((failure) => failure.kind)).toStrictEqual([
      ...FAILURE_KINDS,
    ]);
  });

  it.each(failures)("[failure] fallback policy for $kind", (failure) => {
    expect(isFallbackAllowed(failure)).toBe(failure.kind === "engine-declined");
  });

  it.each(recoveryCases)("[failure] recovery for $name", (item) => {
    expect(recoveryFor(item.failure)).toBe(item.recovery);
  });

  it("wraps a failure in a named error", () => {
    const failure = declined("no usable pixels");
    const error = new FailureError(failure);

    expect(error).toBeInstanceOf(FailureError);
    expect(error.name).toBe("FailureError");
    expect(error.failure).toBe(failure);
    expect(error.message).toContain("no usable pixels");
  });

  it("includes the failure reason in the error message", () => {
    const error = new FailureError({
      kind: "clipboard-blocked",
      reason: "insecure context",
    });

    expect(error.message).toContain("Clipboard blocked");
    expect(error.message).toContain("insecure context");
  });

  it("includes failure details in the error message", () => {
    const tooLarge = new FailureError(tooLargeFailure);
    const mismatch = new FailureError(encodeMismatchFailure);

    expect(tooLarge.message).toContain("300000000");
    expect(mismatch.message).toContain("image/jpeg");
  });

  it("preserves the cause of an unknown failure", () => {
    const cause = new Error("socket closed");
    const error = new FailureError({ cause, kind: "unknown" });

    expect(error.cause).toBe(cause);
  });
});
