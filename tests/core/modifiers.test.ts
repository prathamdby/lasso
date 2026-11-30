import { describe, expect, it } from "vitest";

import { keyIntent, resizeIntent } from "../../src/core/modifiers";
import type {
  KeyEventLike,
  ModifierState,
  OverlayPhase,
  ResizeIntent,
  ResizePlatform,
} from "../../src/core/modifiers";

const modifiers = (
  shiftKey = false,
  ctrlKey = false,
  altKey = false,
  metaKey = false
): ModifierState => ({ altKey, ctrlKey, metaKey, shiftKey });

const keyEvent = (
  key: string,
  ctrlKey = false,
  metaKey = false,
  altKey = false,
  isComposing = false
): KeyEventLike => ({ altKey, ctrlKey, isComposing, key, metaKey });

interface ResizeCase {
  readonly name: string;
  readonly platform: ResizePlatform;
  readonly event: ModifierState;
  readonly expected: ResizeIntent;
}

const resizeCases: readonly ResizeCase[] = [
  {
    name: "Option centers on macOS",
    platform: "mac",
    event: modifiers(false, false, true),
    expected: { centered: true, preserveAspect: false },
  },
  {
    name: "Ctrl does not center on macOS",
    platform: "mac",
    event: modifiers(false, true),
    expected: { centered: false, preserveAspect: false },
  },
  {
    name: "Ctrl centers on Windows",
    platform: "win",
    event: modifiers(false, true),
    expected: { centered: true, preserveAspect: false },
  },
  {
    name: "Alt does not center on Windows",
    platform: "win",
    event: modifiers(false, false, true),
    expected: { centered: false, preserveAspect: false },
  },
  {
    name: "Ctrl centers on Linux",
    platform: "linux",
    event: modifiers(false, true),
    expected: { centered: true, preserveAspect: false },
  },
  {
    name: "Alt does not center on Linux",
    platform: "linux",
    event: modifiers(false, false, true),
    expected: { centered: false, preserveAspect: false },
  },
  {
    name: "Shift preserves aspect and combines with centering",
    platform: "mac",
    event: modifiers(true, false, true),
    expected: { centered: true, preserveAspect: true },
  },
];

const PHASES: readonly OverlayPhase[] = [
  "preview",
  "hover",
  "locked",
  "pick-add",
  "resizing",
  "running",
  "done",
  "error",
];

const ACTION_PHASES: readonly OverlayPhase[] = ["locked", "pick-add", "error"];

const NON_ACTION_PHASES: readonly OverlayPhase[] = [
  "preview",
  "hover",
  "resizing",
  "running",
  "done",
];

describe("core/modifiers", () => {
  it.each(resizeCases)("[D1] $name", ({ platform, event, expected }) => {
    expect(resizeIntent(event, platform)).toStrictEqual(expected);
  });

  it.each(PHASES)("[I14] Escape cancels in %s", (phase) => {
    expect(keyIntent(keyEvent("Escape"), phase)).toBe("cancel");
  });

  it.each(ACTION_PHASES)("[I14] bare C and S act in %s", (phase) => {
    expect(keyIntent(keyEvent("c"), phase)).toBe("copy");
    expect(keyIntent(keyEvent("s"), phase)).toBe("save");
  });

  it.each(NON_ACTION_PHASES)("[I14] C and S are ignored in %s", (phase) => {
    expect(keyIntent(keyEvent("c"), phase)).toBe("none");
    expect(keyIntent(keyEvent("s"), phase)).toBe("none");
  });

  it("[I14] uses Ctrl/Cmd with C and S", () => {
    expect(keyIntent(keyEvent("c", true), "locked")).toBe("copy");
    expect(keyIntent(keyEvent("c", false, true), "locked")).toBe("copy");
    expect(keyIntent(keyEvent("s", true), "locked")).toBe("save");
    expect(keyIntent(keyEvent("s", false, true), "locked")).toBe("save");
  });

  it("[I14] accepts uppercase C and S", () => {
    expect(keyIntent(keyEvent("C"), "locked")).toBe("copy");
    expect(keyIntent(keyEvent("S"), "error")).toBe("save");
  });

  it("[I14] ignores composing input", () => {
    expect(
      keyIntent(keyEvent("Escape", false, false, false, true), "locked")
    ).toBe("none");
    expect(keyIntent(keyEvent("c", false, false, false, true), "locked")).toBe(
      "none"
    );
    expect(keyIntent(keyEvent("s", false, false, false, true), "error")).toBe(
      "none"
    );
  });

  it("[I14] ignores Alt combinations and unrelated keys", () => {
    expect(keyIntent(keyEvent("c", false, false, true), "locked")).toBe("none");
    expect(keyIntent(keyEvent("s", false, false, true), "error")).toBe("none");
    expect(keyIntent(keyEvent("Enter"), "locked")).toBe("none");
    expect(keyIntent(keyEvent("ArrowLeft"), "locked")).toBe("none");
  });
});
