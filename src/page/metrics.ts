/**
 * Page size, scroll, DPR, scrollbar, and RTL measurements, plus the two
 * scroll choreography helpers a full-page capture needs:
 *
 * - D9: root scroll styles are neutralized through the style ledger, so snap,
 *   smooth scrolling, and scroll anchoring cannot move the page away from a
 *   requested offset, and the page's own declarations return on restore.
 * - D10: the layout viewport width excludes the scrollbar column; RTL pages
 *   report the offset of a left-side scrollbar.
 */

import type { Size } from "../core/coords";
import type { Scope } from "../core/scope";
import type { StepOutcome } from "../core/steps";
import { iterate } from "../core/steps";
import type { StyleLedger } from "./style-ledger";

const SETTLE_FRAMES = 10;
const SETTLE_STABLE_FRAMES = 3;
const DEFAULT_DPR = 1;

const ROOT_SCROLL_STYLES = [
  ["scroll-behavior", "auto"],
  ["scroll-snap-type", "none"],
  ["overflow-anchor", "none"],
] as const;

export interface PageMetrics {
  readonly contentOffsetXCss: number;
  readonly dpr: number;
  readonly innerWidth: number;
  readonly pageHeightCss: number;
  readonly pageWidthCss: number;
  readonly rtl: boolean;
  readonly scrollbarWidthCss: number;
  readonly scrollX: number;
  readonly scrollY: number;
  readonly viewportHeightCss: number;
  readonly viewportWidthCss: number;
}

export const layoutViewportSize = (win: Window = window): Size => {
  const root = win.document.documentElement;
  return {
    width: root.clientWidth || win.innerWidth,
    height: root.clientHeight || win.innerHeight,
  };
};

export interface ScrollSettleOptions {
  /** Frame source. Tests inject a deterministic one. */
  readonly nextFrame?: () => Promise<void>;
  readonly maxFrames?: number;
  readonly stableFrames?: number;
  readonly win?: Window;
}

interface SettleState {
  readonly frames: number;
  readonly lastY: number;
  readonly stable: number;
}

const sceneSize = (
  doc: Document
): { readonly height: number; readonly width: number } => {
  const { documentElement: html } = doc;
  const { body } = doc;
  return {
    height: Math.max(html.scrollHeight, body?.scrollHeight ?? 0),
    width: Math.max(html.scrollWidth, body?.scrollWidth ?? 0),
  };
};

export const pageMetrics = (
  win: Window = window,
  doc: Document = win.document
): PageMetrics => {
  const html = doc.documentElement;
  const viewportWidthCss = html.clientWidth;
  const rtl = win.getComputedStyle(html).direction === "rtl";
  const scrollbarWidthCss = Math.max(0, win.innerWidth - viewportWidthCss);
  const { height, width } = sceneSize(doc);

  return {
    contentOffsetXCss: rtl && scrollbarWidthCss > 0 ? scrollbarWidthCss : 0,
    dpr: win.devicePixelRatio || DEFAULT_DPR,
    innerWidth: win.innerWidth,
    pageHeightCss: height,
    pageWidthCss: width,
    rtl,
    scrollbarWidthCss,
    scrollX: win.scrollX,
    scrollY: win.scrollY,
    viewportHeightCss: html.clientHeight,
    viewportWidthCss,
  };
};

/**
 * D9: freeze every scroll behavior that can move the page after a requested
 * offset. Written with `!important` through the ledger so page rules cannot
 * outrank it, and restored semantically when the capture scope closes.
 */
export const neutralizeScrollStyles = (
  ledger: StyleLedger,
  doc: Document = document
): void => {
  const roots: HTMLElement[] = [doc.documentElement];
  if (doc.body !== null) {
    roots.push(doc.body);
  }

  for (const root of roots) {
    for (const [property, value] of ROOT_SCROLL_STYLES) {
      ledger.set(root, property, value, "important");
    }
  }
};

const waitForAnimationFrame = (win: Window): Promise<void> => {
  const deferred = Promise.withResolvers<undefined>();
  win.requestAnimationFrame(() => {
    deferred.resolve(undefined);
  });
  return deferred.promise;
};

const raceWithAbort = <T>(
  work: Promise<T>,
  signal: AbortSignal
): Promise<T> => {
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }

  const deferred = Promise.withResolvers<T>();
  const onAbort = (): void => {
    deferred.reject(signal.reason);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  const settle = async (): Promise<void> => {
    try {
      deferred.resolve(await work);
    } catch (error) {
      deferred.reject(error);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };
  void settle();

  return deferred.promise;
};

/**
 * Scrolls to `targetY` and waits for the page to settle: at most 10 frames,
 * stopping after 3 consecutive frames report the same `scrollY`. Runs through
 * `steps.iterate`, so there is no `await` inside a loop and an abort rejects
 * as soon as the signal fires.
 */
export const scrollToSettled = (
  targetY: number,
  signal: AbortSignal,
  options: ScrollSettleOptions = {}
): Promise<number> => {
  const win = options.win ?? window;
  const maxFrames = Math.max(1, options.maxFrames ?? SETTLE_FRAMES);
  const stableGoal = Math.max(1, options.stableFrames ?? SETTLE_STABLE_FRAMES);
  const nextFrame = options.nextFrame ?? (() => waitForAnimationFrame(win));

  signal.throwIfAborted();
  win.scrollTo(win.scrollX, targetY);

  const step = async (
    state: SettleState,
    stepSignal: AbortSignal
  ): Promise<StepOutcome<SettleState, number>> => {
    await raceWithAbort(nextFrame(), stepSignal);
    stepSignal.throwIfAborted();

    const { scrollY } = win;
    const stable = scrollY === state.lastY ? state.stable + 1 : 0;
    const frames = state.frames + 1;

    if (stable >= stableGoal || frames >= maxFrames) {
      return { done: true, value: scrollY };
    }

    return { done: false, next: { frames, lastY: scrollY, stable } };
  };

  const initial: SettleState = {
    frames: 0,
    lastY: win.scrollY,
    stable: 0,
  };

  return iterate(initial, step, signal);
};

/**
 * I13: every exit path puts the page back where the capture found it. The
 * scroll position is a scope-owned resource, like the style log.
 */
export const restoreScroll = (
  scope: Scope,
  initialX: number,
  initialY: number,
  win: Window = window
): void => {
  scope.defer(
    () => {
      win.scrollTo(initialX, initialY);
    },
    { label: "restore scroll" }
  );
};
