/**
 * Fixed-element freezer, ported from the v1 implementation.
 *
 * A full-page stitch must render fixed and sticky elements once, at an honest
 * document position, or hide them when no honest position exists (I3). Every
 * inline declaration goes through the style ledger (I4), and the Lasso host is
 * skipped by identity before its computed style is read (§8.2).
 */

import type { BorderOffsets, Rect } from "../core/geometry";
import {
  absoluteOffsetFor,
  establishesContainingBlock,
  treatmentFor,
} from "../core/geometry";
import type { StyleLedger } from "./style-ledger";

const IMPORTANT = "important";
const INSET_SIDES = new Set(["top", "right", "bottom", "left"]);

interface FreezerOptions {
  readonly exclude: Element | null;
  readonly ledger: StyleLedger;
  readonly doc?: Document;
  readonly win?: Window;
}

interface StuckElement {
  readonly el: HTMLElement;
  readonly position: string;
  readonly offsets: readonly string[];
}

export interface Freezer {
  /** Handles elements that are not yet frozen. Safe after every scroll. */
  readonly pin: () => void;
}

const documentRectOf = (el: Element, win: Window): Rect => {
  const rect = el.getBoundingClientRect();
  return {
    height: rect.height,
    width: rect.width,
    x: rect.x + win.scrollX,
    y: rect.y + win.scrollY,
  };
};

const PIXEL_SUFFIX = /px$/u;

const pixels = (value: string): number =>
  Number(value.replace(PIXEL_SUFFIX, "")) || 0;

const borderOffsetsOf = (style: CSSStyleDeclaration): BorderOffsets => ({
  left: pixels(style.borderLeftWidth),
  top: pixels(style.borderTopWidth),
});

const stickyOffsets = (
  inline: CSSStyleDeclaration,
  computed: CSSStyleDeclaration
): string[] => {
  if (computed.inset === "auto") {
    return [];
  }
  // A shorthand backed by var() exposes empty longhands. Record it whole.
  const inset = inline.getPropertyValue("inset");
  // Restore overlapping logical and physical insets in cascade order. The
  // ledger unwinds writes backwards, and browsers can reorder changed sides.
  const properties = new Set<string>();
  for (let index = inline.length - 1; index >= 0; index -= 1) {
    const name = inline.item(index);
    if (INSET_SIDES.has(name)) {
      properties.add(inset ? "inset" : name);
    } else if (name.startsWith("inset-")) {
      const axis = name.startsWith("inset-block")
        ? "inset-block"
        : "inset-inline";
      properties.add(inline.getPropertyValue(axis) ? axis : name);
    }
  }
  if (inset) {
    properties.add("inset");
  } else {
    for (const side of INSET_SIDES) {
      properties.add(side);
    }
  }
  return [...properties].filter((name) => {
    const value = computed.getPropertyValue(name);
    return value !== "" && value !== "auto";
  });
};

export const createFreezer = (options: FreezerOptions): Freezer => {
  const win = options.win ?? window;
  const doc = options.doc ?? win.document;
  const { exclude, ledger } = options;

  const handledFixed = new WeakSet<Element>();
  const absolutePinned = new Set<HTMLElement>();

  const isExcluded = (el: Element): boolean =>
    exclude !== null && (el === exclude || exclude.contains(el));

  const layoutRectOf = (el: HTMLElement): Rect =>
    ledger.withTemporary(el, "transform", "none", IMPORTANT, () =>
      documentRectOf(el, win)
    );

  const containingBlockOf = (el: HTMLElement): HTMLElement | null => {
    let parent = el.parentElement;
    while (parent !== null) {
      if (establishesContainingBlock(win.getComputedStyle(parent))) {
        return parent;
      }
      parent = parent.parentElement;
    }
    return null;
  };

  const hide = (el: HTMLElement): void => {
    ledger.set(el, "visibility", "hidden", IMPORTANT);
  };

  const pinElement = (el: HTMLElement): void => {
    const target = layoutRectOf(el);
    const container = containingBlockOf(el);

    let containerRect: Rect | null = null;
    let containerBorder: BorderOffsets | null = null;
    if (container !== null) {
      const style = win.getComputedStyle(container);
      containerRect = documentRectOf(container, win);
      containerBorder = borderOffsetsOf(style);
    }

    const { left, top } = absoluteOffsetFor(
      target,
      containerRect,
      containerBorder
    );

    ledger.set(el, "position", "absolute", IMPORTANT);
    ledger.set(el, "top", `${top}px`, IMPORTANT);
    ledger.set(el, "left", `${left}px`, IMPORTANT);
    ledger.set(el, "width", `${target.width}px`, IMPORTANT);
    ledger.set(el, "height", `${target.height}px`, IMPORTANT);
    ledger.set(el, "margin-top", "0px", IMPORTANT);
    ledger.set(el, "margin-right", "0px", IMPORTANT);
    ledger.set(el, "margin-bottom", "0px", IMPORTANT);
    ledger.set(el, "margin-left", "0px", IMPORTANT);
  };

  // A page re-render can rewrite an element's style attribute and turn a
  // pinned element back into a fixed one; hide it before it repeats.
  const hideUnpinned = (): void => {
    for (const el of absolutePinned) {
      if (win.getComputedStyle(el).position === "absolute") {
        continue;
      }
      absolutePinned.delete(el);
      hide(el);
    }
  };

  const collectStuck = (root: ParentNode): StuckElement[] => {
    const found: StuckElement[] = [];

    const visit = (scope: ParentNode): void => {
      for (const el of scope.querySelectorAll<HTMLElement>("*")) {
        if (isExcluded(el)) {
          continue;
        }

        const style = win.getComputedStyle(el);
        const { position } = style;
        if (position === "sticky") {
          found.push({ el, position, offsets: stickyOffsets(el.style, style) });
        } else if (position === "fixed" && !handledFixed.has(el)) {
          found.push({ el, position, offsets: [] });
        }

        // A tree walk stops at a shadow boundary, so open roots need their own
        // pass. Closed roots are unreachable and may still repeat.
        const { shadowRoot } = el;
        if (shadowRoot !== null) {
          visit(shadowRoot);
        }
      }
    };

    visit(root);
    return found;
  };

  const pin = (): void => {
    const root = doc.body ?? doc.documentElement;
    hideUnpinned();

    const seenScrolled = win.scrollY > 0;
    for (const { el, position, offsets } of collectStuck(root)) {
      const treatment = treatmentFor(
        position,
        position === "sticky" ? null : el.getBoundingClientRect(),
        win.innerWidth,
        win.innerHeight,
        { seenScrolled }
      );

      if (treatment === "release") {
        // Static positioning lets absolute descendants escape the sticky box.
        for (const property of offsets) {
          ledger.set(el, property, "auto", IMPORTANT);
        }
        continue;
      }

      handledFixed.add(el);
      if (treatment === "hide") {
        hide(el);
      } else {
        pinElement(el);
        absolutePinned.add(el);
      }
    }
  };

  return { pin };
};
