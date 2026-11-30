/**
 * Hit-testing heuristics and the multi-select element set, ported from the v1
 * overlay's `resolvePickTarget` and `unionRects` (I8).
 *
 * Media wins first, layout shells are skipped, and tiny inline elements are
 * promoted to a meaningful ancestor (at most two levels). Lasso's own host is
 * never a pick target.
 */

import type { Point, ViewportRect } from "../core/coords";
import { union, viewportRect } from "../core/coords";

export const MIN_SELECTION_PX = 12;
export const DRAG_THRESHOLD_PX = 4;

const MAX_PROMOTION_DEPTH = 2;
const MIN_PICK_SIZE_PX = 2;
const TINY_WIDTH_PX = 28;
const TINY_HEIGHT_PX = 20;

const LAYOUT_SHELL_TALL_RATIO = 0.88;
const LAYOUT_SHELL_WIDE_RATIO = 0.35;
const LAYOUT_SHELL_PAGE_WIDE_RATIO = 0.9;
const LAYOUT_SHELL_PAGE_TALL_RATIO = 0.5;

const MEDIA_SELECTOR = "img, video, canvas, svg, picture, iframe, [role='img']";
const INLINE_TAGS =
  /^(?:A|ABBR|B|CODE|EM|I|LABEL|MARK|SMALL|SPAN|STRONG|TIME)$/iu;

interface RectLike {
  readonly height: number;
  readonly width: number;
}

const isLayoutShell = (
  rect: RectLike,
  viewportWidth: number,
  viewportHeight: number
): boolean => {
  const tall = rect.height >= viewportHeight * LAYOUT_SHELL_TALL_RATIO;
  const wide = rect.width >= viewportWidth * LAYOUT_SHELL_WIDE_RATIO;
  const pageWide = rect.width >= viewportWidth * LAYOUT_SHELL_PAGE_WIDE_RATIO;
  return (
    (tall && wide) ||
    (pageWide && rect.height >= viewportHeight * LAYOUT_SHELL_PAGE_TALL_RATIO)
  );
};

const shouldPromote = (el: Element): boolean => {
  const rect = el.getBoundingClientRect();
  const tiny = rect.width < TINY_WIDTH_PX || rect.height < TINY_HEIGHT_PX;
  return tiny && INLINE_TAGS.test(el.tagName);
};

const isPageElement = (el: Element): boolean =>
  el !== document.body && el !== document.documentElement;

const isPickCandidate = (
  el: Element,
  viewportWidth: number,
  viewportHeight: number
): boolean => {
  if (!isPageElement(el)) {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return (
    rect.width >= MIN_PICK_SIZE_PX &&
    rect.height >= MIN_PICK_SIZE_PX &&
    !isLayoutShell(rect, viewportWidth, viewportHeight)
  );
};

const promoteTarget = (
  candidate: Element,
  viewportWidth: number,
  viewportHeight: number
): Element => {
  let target = candidate;

  for (let depth = 0; depth < MAX_PROMOTION_DEPTH; depth += 1) {
    if (!shouldPromote(target)) {
      break;
    }

    const { parentElement: parent } = target;
    if (parent === null || !isPageElement(parent)) {
      break;
    }

    const parentRect = parent.getBoundingClientRect();
    if (isLayoutShell(parentRect, viewportWidth, viewportHeight)) {
      break;
    }

    target = parent;
  }

  return target;
};

const isHostElement = (el: Element, host: Element | null): boolean =>
  host !== null && (el === host || host.contains(el));

export const resolvePickTarget = (
  x: number,
  y: number,
  host: Element | null
): Element | null => {
  const stack = document.elementsFromPoint?.(x, y) ?? [];
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const pageStack = stack.filter((el) => !isHostElement(el, host));

  const media = pageStack.find((el) => el.matches(MEDIA_SELECTOR));
  if (media !== undefined) {
    return media;
  }

  const candidate = pageStack.find((el) =>
    isPickCandidate(el, viewportWidth, viewportHeight)
  );
  const fallback = pageStack.find(
    (el) => el !== document.body && el !== document.documentElement
  );
  const target = candidate ?? fallback;
  if (target === undefined) {
    return null;
  }

  return promoteTarget(target, viewportWidth, viewportHeight);
};

export interface PickSet {
  readonly add: (el: Element) => void;
  readonly clear: () => void;
  readonly count: () => number;
  readonly elements: () => Element[];
  readonly has: (el: Element) => boolean;
  readonly toggle: (el: Element) => void;
  readonly unionRect: () => ViewportRect | null;
}

export const createPickSet = (): PickSet => {
  const members = new Set<Element>();

  return {
    add: (el) => {
      members.add(el);
    },

    clear: () => {
      members.clear();
    },

    count: () => members.size,

    elements: () => [...members],

    has: (el) => members.has(el),

    toggle: (el) => {
      if (members.has(el)) {
        members.delete(el);
      } else {
        members.add(el);
      }
    },

    unionRect: () => {
      const rects: ViewportRect[] = [];
      for (const el of members) {
        if (!el.isConnected) {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
          continue;
        }
        rects.push(viewportRect(rect.x, rect.y, rect.width, rect.height));
      }
      return rects.length === 0 ? null : union(rects);
    },
  };
};

export const meetsMinimumSelection = (rect: RectLike): boolean =>
  rect.width >= MIN_SELECTION_PX && rect.height >= MIN_SELECTION_PX;

export const passesDragThreshold = (start: Point, end: Point): boolean =>
  Math.hypot(end.x - start.x, end.y - start.y) >= DRAG_THRESHOLD_PX;
