/**
 * Window-level page input while the overlay is active (§8.1).
 *
 * Events from inside the closed shadow root are retargeted to the host, so the
 * retargeting rules are explicit:
 *
 * - Keys that map to a capture intent are handled regardless of the target,
 *   including `target === host` (focus can sit on a toolbar button), and stop
 *   the event before the page or a page `<dialog>` sees it (I14, §8.12).
 * - Navigation and editing keys are never intercepted here.
 * - Pointer events over Lasso UI are ignored; page targets drive hover, pick,
 *   and draw.
 * - Page interaction is frozen while the overlay is active: every non-host
 *   page event is suppressed during preview, hover, locked, pick-add,
 *   resizing, and running. Done and error leave the page alone so a floating
 *   toast never freezes the page after capture finishes.
 *
 * Every listener is capture-phase and removed by the scope on close.
 */

import type { KeyIntent, OverlayPhase } from "../core/modifiers";
import { keyIntent } from "../core/modifiers";
import type { Scope } from "../core/scope";

const ACTIVE_PHASES: ReadonlySet<OverlayPhase> = new Set<OverlayPhase>([
  "preview",
  "hover",
  "locked",
  "pick-add",
  "resizing",
  "running",
]);

const isActivePhase = (phase: OverlayPhase): boolean =>
  ACTIVE_PHASES.has(phase);

export interface PageInputHandlers {
  readonly getPhase: () => OverlayPhase;
  readonly onKeyIntent: (intent: KeyIntent, event: KeyboardEvent) => void;
  readonly onPointerDown: (event: PointerEvent) => void;
  readonly onPointerMove: (event: PointerEvent) => void;
  readonly onPointerUp?: (event: PointerEvent) => void;
  readonly onPointerCancel?: (event: PointerEvent) => void;
}

const suppress = (event: Event): void => {
  event.preventDefault();
  event.stopImmediatePropagation();
};

export const bindPageInput = (
  scope: Scope,
  host: Element,
  handlers: PageInputHandlers,
  win: Window = window
): void => {
  const blurActiveElement = (): void => {
    const doc = win.document;
    if (doc === undefined) {
      return;
    }
    const active = doc.activeElement;
    if (active instanceof HTMLElement && active !== host) {
      active.blur();
    }
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    const intent = keyIntent(event, handlers.getPhase());
    if (intent === "none") {
      return;
    }
    suppress(event);
    handlers.onKeyIntent(intent, event);
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.target === host) {
      return;
    }
    if (!isActivePhase(handlers.getPhase())) {
      return;
    }
    suppress(event);
    handlers.onPointerDown(event);
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (event.target === host) {
      return;
    }
    if (!isActivePhase(handlers.getPhase())) {
      return;
    }
    suppress(event);
    handlers.onPointerMove(event);
  };

  const onPointerUp = (event: PointerEvent): void => {
    if (event.target !== host && isActivePhase(handlers.getPhase())) {
      suppress(event);
    }
    handlers.onPointerUp?.(event);
  };

  const onPointerCancel = (event: PointerEvent): void => {
    if (event.target !== host && isActivePhase(handlers.getPhase())) {
      suppress(event);
    }
    handlers.onPointerCancel?.(event);
  };

  const onPageGesture = (event: Event): void => {
    if (event.target === host) {
      return;
    }
    if (!isActivePhase(handlers.getPhase())) {
      return;
    }
    suppress(event);
  };

  // Register the disposer before attaching, so a closed scope never leaves a
  // listener behind.
  scope.defer(
    () => {
      win.removeEventListener("keydown", onKeyDown, true);
      win.removeEventListener("pointerdown", onPointerDown, true);
      win.removeEventListener("pointermove", onPointerMove, true);
      win.removeEventListener("pointerup", onPointerUp, true);
      win.removeEventListener("pointercancel", onPointerCancel, true);
      win.removeEventListener("mousedown", onPageGesture, true);
      win.removeEventListener("mouseup", onPageGesture, true);
      win.removeEventListener("click", onPageGesture, true);
      win.removeEventListener("auxclick", onPageGesture, true);
      win.removeEventListener("dblclick", onPageGesture, true);
      win.removeEventListener("contextmenu", onPageGesture, true);
      win.removeEventListener("dragstart", onPageGesture, true);
      win.removeEventListener("selectstart", onPageGesture, true);
      win.removeEventListener("touchstart", onPageGesture, true);
      win.removeEventListener("touchmove", onPageGesture, true);
      win.removeEventListener("touchend", onPageGesture, true);
      win.removeEventListener("wheel", onPageGesture, true);
      win.removeEventListener("submit", onPageGesture, true);
    },
    { label: "page input" }
  );

  blurActiveElement();

  win.addEventListener("keydown", onKeyDown, { capture: true });
  win.addEventListener("pointerdown", onPointerDown, { capture: true });
  win.addEventListener("pointermove", onPointerMove, { capture: true });
  win.addEventListener("pointerup", onPointerUp, { capture: true });
  win.addEventListener("pointercancel", onPointerCancel, { capture: true });
  win.addEventListener("mousedown", onPageGesture, { capture: true });
  win.addEventListener("mouseup", onPageGesture, { capture: true });
  win.addEventListener("click", onPageGesture, { capture: true });
  win.addEventListener("auxclick", onPageGesture, { capture: true });
  win.addEventListener("dblclick", onPageGesture, { capture: true });
  win.addEventListener("contextmenu", onPageGesture, { capture: true });
  win.addEventListener("dragstart", onPageGesture, { capture: true });
  win.addEventListener("selectstart", onPageGesture, { capture: true });
  win.addEventListener("touchstart", onPageGesture, {
    capture: true,
    passive: false,
  });
  win.addEventListener("touchmove", onPageGesture, {
    capture: true,
    passive: false,
  });
  win.addEventListener("touchend", onPageGesture, { capture: true });
  win.addEventListener("wheel", onPageGesture, {
    capture: true,
    passive: false,
  });
  win.addEventListener("submit", onPageGesture, { capture: true });
};
