/**
 * Every user-facing string in one place.
 *
 * Labels derived from an encoded image always come from the blob's actual
 * MIME type (I20), never from the format the user requested. A requested WebP
 * that the browser encoded as PNG is labelled PNG.
 */

import type { Failure } from "../core/failure";

export type CauseAction = "save-png" | "try-again" | "close";

/** Failure kinds the HUD can show that the core taxonomy does not model. */
export type AdditionalCauseKind =
  | "clipboard-unavailable"
  | "interrupted"
  | "save-failed"
  | "sw-disconnected";

export type CauseFailure =
  | Failure
  | { readonly kind: AdditionalCauseKind; readonly reason?: string };

export interface CauseLabel {
  readonly headline: string;
  readonly explanation: string;
  readonly primaryAction: CauseAction;
}

export const copy = {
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
  stitching: (done: number, total: number): string =>
    `Stitching ${done}/${total}…`,
  encoding: "Encoding…",

  restrictedTitle: "Lasso can't run on this page",
  restrictedBody: "Browser pages and stores are protected",
  allowFileAccess: "Allow file access",
  copyVisibleArea: "Copy visible area",
  saveVisibleArea: "Save visible area",
  keepPopupOpen: "Keep popup open until copy finishes",

  escDismisses: "Esc dismisses",

  savedPngTooWideForWebP: "Saved PNG · too wide for WebP",
  savedPngWebPNotSupported: "Saved PNG · WebP not supported here",
  capturedPartialPage: "Captured partial page",
  croppedToWidth: (width: number): string =>
    `Cropped to ${Math.round(width)} px wide`,

  savePng: "Save PNG",
  tryAgain: "Try again",
  copy: "Copy",
  dismiss: "Dismiss",
} as const;

const GENERIC_CAUSE: CauseLabel = {
  headline: "Capture failed",
  explanation: "Something went wrong before the capture finished.",
  primaryAction: "try-again",
};

const INTERRUPTED_CAUSE: CauseLabel = {
  headline: "Capture interrupted",
  explanation:
    "The background worker stopped before the capture finished. Nothing was saved.",
  primaryAction: "try-again",
};

const CLIPBOARD_BLOCKED_CAUSE: CauseLabel = {
  headline: "Clipboard blocked",
  explanation:
    "This page is not secure or blocked clipboard access. Press S to save a PNG instead.",
  primaryAction: "save-png",
};

const SAVE_FAILED_CODE = "save-failed";
const SAVE_FAILED_NAME = "SaveFailedError";

const CAUSE_BY_KIND: Readonly<Record<string, CauseLabel>> = {
  "clipboard-blocked": CLIPBOARD_BLOCKED_CAUSE,
  "clipboard-unavailable": CLIPBOARD_BLOCKED_CAUSE,
  "too-large": {
    headline: "Too large",
    explanation:
      "The image is larger than the clipboard allows. Press S to save a PNG instead.",
    primaryAction: "save-png",
  },
  [SAVE_FAILED_CODE]: {
    headline: "Save failed",
    explanation:
      "The image was captured but the download could not start. Press S to try saving again.",
    primaryAction: "save-png",
  },
  "sw-interrupted": INTERRUPTED_CAUSE,
  interrupted: INTERRUPTED_CAUSE,
  "sw-disconnected": INTERRUPTED_CAUSE,
  "tab-changed": {
    headline: "Tab changed",
    explanation:
      "The active tab changed before the capture finished. Nothing was saved.",
    primaryAction: "try-again",
  },
};

const formatNameFor = (mime: string): string => {
  if (mime === "image/png") {
    return "PNG";
  }
  if (mime === "image/jpeg") {
    return "JPEG";
  }
  if (mime === "image/webp") {
    return "WebP";
  }

  const subtype = mime.startsWith("image/")
    ? mime.slice("image/".length)
    : mime;
  const plus = subtype.indexOf("+");
  const base = plus === -1 ? subtype : subtype.slice(0, plus);
  return base.length === 0 ? "Image" : base.toUpperCase();
};

/**
 * Done label for an encoded output (I20).
 *
 * `fallbackNotice` wins when the plan already has a more precise explanation,
 * such as "Saved PNG · WebP not supported here".
 */
export const savedLabel = (
  mime: string,
  parts: number,
  fallbackNotice?: string
): string => {
  if (fallbackNotice !== undefined) {
    return fallbackNotice;
  }

  const formatName = formatNameFor(mime);
  if (parts > 1) {
    return `Saved ${parts} ${formatName} parts`;
  }
  return `Saved ${formatName}`;
};

export const copiedLabel = (durationSec: number): string =>
  `Copied to clipboard · ${durationSec.toFixed(1)}s`;

/*
 * Downloads names its error type, but Level 4 cannot import the Level 1
 * adapter. The code and name are its public structural contract, so checking
 * them here keeps `hierarchy.test.ts` green while still mapping save failures
 * to the actionable "Save failed" HUD cause.
 */
const isSaveFailedCause = (cause: unknown): boolean => {
  if (typeof cause !== "object" || cause === null) {
    return false;
  }
  const code: unknown = Reflect.get(cause, "code");
  const name: unknown = Reflect.get(cause, "name");
  return code === SAVE_FAILED_CODE || name === SAVE_FAILED_NAME;
};

export const causeLabel = (failure: CauseFailure): CauseLabel => {
  if (failure.kind === "unknown" && isSaveFailedCause(failure.cause)) {
    return CAUSE_BY_KIND[SAVE_FAILED_CODE] ?? GENERIC_CAUSE;
  }
  return CAUSE_BY_KIND[failure.kind] ?? GENERIC_CAUSE;
};

export const formatDimensions = (width: number, height: number): string =>
  `${Math.round(width)} × ${Math.round(height)}`;

export const formatShortcutChips = (
  shortcut: string | undefined
): readonly string[] => {
  if (shortcut === undefined) {
    return [];
  }

  const chips: string[] = [];
  for (const part of shortcut.split("+")) {
    const chip = part.trim();
    if (chip.length > 0) {
      chips.push(chip);
    }
  }
  return chips;
};
