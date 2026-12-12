import { describe, expect, it } from "vitest";

import { asCaptureId } from "../../src/protocol/envelope";
import {
  isPopupCommand,
  isSessionCommand,
  isSessionEvent,
} from "../../src/protocol/ops";

const CAPTURE_ID = asCaptureId("capture-ops");

describe("protocol/ops", () => {
  it("accepts every copyOutcome result and rejects malformed ones", () => {
    expect(
      isSessionCommand({
        captureId: CAPTURE_ID,
        kind: "copyOutcome",
        outcome: "written",
        transferId: "transfer-1",
      })
    ).toBeTruthy();
    expect(
      isSessionCommand({
        captureId: CAPTURE_ID,
        kind: "copyOutcome",
        outcome: "blocked",
        reason: "no activation",
        transferId: "transfer-2",
      })
    ).toBeTruthy();
    expect(
      isSessionCommand({
        captureId: CAPTURE_ID,
        kind: "copyOutcome",
        outcome: "too-large",
        transferId: "transfer-3",
      })
    ).toBeTruthy();
    expect(
      isSessionCommand({
        captureId: CAPTURE_ID,
        kind: "copyOutcome",
        outcome: "interrupted",
        transferId: "transfer-4",
      })
    ).toBeFalsy();
    expect(
      isSessionCommand({
        captureId: CAPTURE_ID,
        kind: "copyOutcome",
        outcome: "written",
        transferId: "",
      })
    ).toBeFalsy();
  });

  it("carries an overlay start mode on openPreview", () => {
    for (const mode of [
      "preview",
      "pick",
      "freestyle",
      "visible",
      "fullpage",
    ]) {
      expect(isSessionEvent({ kind: "openPreview", mode })).toBeTruthy();
    }
    expect(isSessionEvent({ kind: "openPreview" })).toBeTruthy();
    expect(
      isSessionEvent({ kind: "openPreview", mode: "unknown" })
    ).toBeFalsy();
  });

  it.each(["visible", "fullpage"])(
    "allows a %s overlay request from the popup",
    (mode) => {
      expect(
        isPopupCommand({ kind: "openOverlay", mode, tabId: 3 })
      ).toBeTruthy();
    }
  );
});
