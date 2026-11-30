/**
 * Platform mapping from modifier keys and keyboard events to capture intents.
 *
 * D1: centered resize is Option on macOS and Ctrl on Windows/Linux. Alt never
 * centers on Windows or Linux because it opens the window menu there. Shift
 * preserves the aspect ratio and composes with centering.
 */

export type ResizePlatform = "mac" | "win" | "linux";

export interface ModifierState {
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
}

export interface ResizeIntent {
  readonly centered: boolean;
  readonly preserveAspect: boolean;
}

export type OverlayPhase =
  | "preview"
  | "hover"
  | "locked"
  | "pick-add"
  | "resizing"
  | "running"
  | "done"
  | "error";

export type KeyIntent = "cancel" | "copy" | "save" | "none";

export interface KeyEventLike {
  readonly key: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly isComposing?: boolean;
}

const ACTION_PHASES: ReadonlySet<OverlayPhase> = new Set<OverlayPhase>([
  "locked",
  "pick-add",
  "error",
]);

export const resizeIntent = (
  event: ModifierState,
  platform: ResizePlatform
): ResizeIntent => ({
  centered: platform === "mac" ? event.altKey : event.ctrlKey,
  preserveAspect: event.shiftKey,
});

export const keyIntent = (
  event: KeyEventLike,
  phase: OverlayPhase
): KeyIntent => {
  if (event.isComposing === true) {
    return "none";
  }
  if (event.key === "Escape") {
    return "cancel";
  }
  if (!ACTION_PHASES.has(phase) || event.altKey === true) {
    return "none";
  }

  const key = event.key.toLowerCase();
  if (key === "c") {
    return "copy";
  }
  if (key === "s") {
    return "save";
  }
  return "none";
};
