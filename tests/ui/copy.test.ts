import { describe, expect, it } from "vitest";

import type { Failure, FailureKind } from "../../src/core/failure";
import { FAILURE_KINDS } from "../../src/core/failure";
import type { AdditionalCauseKind, CauseLabel } from "../../src/ui/copy";
import {
  causeLabel,
  copiedLabel,
  copy,
  formatDimensions,
  formatShortcutChips,
  savedLabel,
} from "../../src/ui/copy";

const FAILURES: Readonly<Record<FailureKind, Failure>> = {
  cancelled: { kind: "cancelled" },
  "engine-declined": { kind: "engine-declined", reason: "no engine applies" },
  restricted: { kind: "restricted", reason: "browser-protected" },
  "clipboard-blocked": { kind: "clipboard-blocked", reason: "NotAllowedError" },
  "too-large": { kind: "too-large", sizeBytes: 300, limitBytes: 200 },
  "tab-changed": { kind: "tab-changed" },
  "sw-interrupted": { kind: "sw-interrupted" },
  "zoom-changed": { kind: "zoom-changed", expected: 1, actual: 1.25 },
  "encode-mismatch": {
    kind: "encode-mismatch",
    expected: "image/png",
    actual: "image/webp",
  },
  "nothing-captured": { kind: "nothing-captured" },
  busy: { kind: "busy" },
  unknown: { kind: "unknown", cause: new Error("boom") },
};

const failureFor = (kind: FailureKind): Failure => FAILURES[kind];

const GENERIC: CauseLabel = {
  headline: "Capture failed",
  explanation: "Something went wrong before the capture finished.",
  primaryAction: "try-again",
};

const BLOCKED: CauseLabel = {
  headline: "Clipboard blocked",
  explanation:
    "This page is not secure or blocked clipboard access. Press S to save a PNG instead.",
  primaryAction: "save-png",
};

const INTERRUPTED: CauseLabel = {
  headline: "Capture interrupted",
  explanation:
    "The background worker stopped before the capture finished. Nothing was saved.",
  primaryAction: "try-again",
};

const CAUSES: Readonly<Record<FailureKind, CauseLabel>> = {
  cancelled: GENERIC,
  "engine-declined": GENERIC,
  restricted: GENERIC,
  "clipboard-blocked": BLOCKED,
  "too-large": {
    headline: "Too large",
    explanation:
      "The image is larger than the clipboard allows. Press S to save a PNG instead.",
    primaryAction: "save-png",
  },
  "tab-changed": {
    headline: "Tab changed",
    explanation:
      "The active tab changed before the capture finished. Nothing was saved.",
    primaryAction: "try-again",
  },
  "sw-interrupted": INTERRUPTED,
  "zoom-changed": GENERIC,
  "encode-mismatch": GENERIC,
  "nothing-captured": GENERIC,
  busy: GENERIC,
  unknown: GENERIC,
};

const HUD_ONLY_CAUSES: Readonly<Record<AdditionalCauseKind, CauseLabel>> = {
  "clipboard-unavailable": BLOCKED,
  interrupted: INTERRUPTED,
  "sw-disconnected": INTERRUPTED,
  "save-failed": {
    headline: "Save failed",
    explanation:
      "The image was captured but the download could not start. Press S to try saving again.",
    primaryAction: "save-png",
  },
};

describe("copy deck", () => {
  it("provides the action, hint, running, and restricted wording", () => {
    expect({
      captureVisibleArea: copy.captureVisibleArea,
      pickElement: copy.pickElement,
      drawFreestyle: copy.drawFreestyle,
      captureFullPage: copy.captureFullPage,
      close: copy.close,
      format: copy.format,
      setShortcut: copy.setShortcut,
      clickToPick: copy.clickToPick,
      deepPick: copy.deepPick,
      shiftClickToAdd: copy.shiftClickToAdd,
      dragToSelect: copy.dragToSelect,
      cancel: copy.cancel,
      esc: copy.esc,
      capturing: copy.capturing,
      copying: copy.copying,
      saving: copy.saving,
      stitching: copy.stitching(4, 12),
      encoding: copy.encoding,
      restrictedTitle: copy.restrictedTitle,
      restrictedBody: copy.restrictedBody,
      allowFileAccess: copy.allowFileAccess,
      copyVisibleArea: copy.copyVisibleArea,
      saveVisibleArea: copy.saveVisibleArea,
      keepPopupOpen: copy.keepPopupOpen,
      escDismisses: copy.escDismisses,
    }).toStrictEqual({
      captureVisibleArea: "Capture visible area",
      pickElement: "Pick element",
      drawFreestyle: "Draw freestyle",
      captureFullPage: "Capture full page",
      close: "Close",
      format: "Format",
      setShortcut: "Set shortcut",
      clickToPick: "Click to pick",
      deepPick: "Hold Ctrl to pick deeper",
      shiftClickToAdd: "Shift + Click to add",
      dragToSelect: "Drag to select",
      cancel: "Cancel",
      esc: "Esc",
      capturing: "Capturing…",
      copying: "Copying…",
      saving: "Saving…",
      stitching: "Stitching 4/12…",
      encoding: "Encoding…",
      restrictedTitle: "Lasso can't run on this page",
      restrictedBody: "Browser pages and stores are protected",
      allowFileAccess: "Allow file access",
      copyVisibleArea: "Copy visible area",
      saveVisibleArea: "Save visible area",
      keepPopupOpen: "Keep popup open until copy finishes",
      escDismisses: "Esc dismisses",
    });
  });

  it("formats notices, dimensions, and durations", () => {
    expect({
      cropped: copy.croppedToWidth(16_384.4),
      tooWide: copy.savedPngTooWideForWebP,
      unsupported: copy.savedPngWebPNotSupported,
      partial: copy.capturedPartialPage,
      dimensions: formatDimensions(1439.6, 4820.2),
      duration: copiedLabel(1.64),
    }).toStrictEqual({
      cropped: "Cropped to 16384 px wide",
      tooWide: "Saved PNG · too wide for WebP",
      unsupported: "Saved PNG · WebP not supported here",
      partial: "Captured partial page",
      dimensions: "1440 × 4820",
      duration: "Copied to clipboard · 1.6s",
    });
  });

  it("[I20] labels saved output from the actual MIME type", () => {
    expect([
      savedLabel("image/png", 1),
      savedLabel("image/jpeg", 1),
      savedLabel("image/webp", 1),
      savedLabel("image/png", 3),
      savedLabel("image/jpeg", 2),
      savedLabel("image/webp", 4),
      savedLabel("image/avif", 1),
      savedLabel("image/svg+xml", 1),
    ]).toStrictEqual([
      "Saved PNG",
      "Saved JPEG",
      "Saved WebP",
      "Saved 3 PNG parts",
      "Saved 2 JPEG parts",
      "Saved 4 WebP parts",
      "Saved AVIF",
      "Saved SVG",
    ]);
  });

  it("[I20] prefers an explicit fallback notice over a derived label", () => {
    expect([
      savedLabel("image/png", 3, copy.savedPngTooWideForWebP),
      savedLabel("image/png", 1, copy.savedPngWebPNotSupported),
      savedLabel("image/webp", 2, copy.capturedPartialPage),
    ]).toStrictEqual([
      "Saved PNG · too wide for WebP",
      "Saved PNG · WebP not supported here",
      "Captured partial page",
    ]);
  });

  it("maps every failure kind to a headline, explanation, and action", () => {
    for (const kind of FAILURE_KINDS) {
      expect(causeLabel(failureFor(kind))).toStrictEqual(CAUSES[kind]);
    }
  });

  it("maps the HUD-only causes", () => {
    const kinds = Object.keys(HUD_ONLY_CAUSES) as AdditionalCauseKind[];
    expect(kinds.map((kind) => causeLabel({ kind }))).toStrictEqual(
      kinds.map((kind) => HUD_ONLY_CAUSES[kind])
    );
  });

  it("[REV1 #5] maps structural SaveFailedError causes to save-failed", () => {
    const named = new Error("download failed");
    named.name = "SaveFailedError";
    const coded = Object.assign(new Error("download failed"), {
      code: "save-failed",
    });
    const expected: CauseLabel = HUD_ONLY_CAUSES["save-failed"];

    expect([
      causeLabel({ cause: coded, kind: "unknown" }),
      causeLabel({ cause: named, kind: "unknown" }),
      causeLabel({ cause: new Error("boom"), kind: "unknown" }),
    ]).toStrictEqual([expected, expected, GENERIC]);
  });

  it("splits shortcut bindings into key chips", () => {
    expect([
      formatShortcutChips("Ctrl+Shift+S"),
      formatShortcutChips("Command+Shift+S"),
      formatShortcutChips("Alt+Shift+S"),
      formatShortcutChips("Ctrl + Shift + S"),
      formatShortcutChips(undefined),
      formatShortcutChips(""),
    ]).toStrictEqual([
      ["Ctrl", "Shift", "S"],
      ["Command", "Shift", "S"],
      ["Alt", "Shift", "S"],
      ["Ctrl", "Shift", "S"],
      [],
      [],
    ]);
  });
});
