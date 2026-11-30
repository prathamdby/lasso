/**
 * Closed-shadow overlay host.
 *
 * The host sheet is adopted before the element enters the document, so no
 * unstyled frame can exist. The host carries no inline style at any point:
 * capture hiding is the `data-lasso-hidden` attribute plus the shadow sheet's
 * own rule, and placement replaces inline positioning with `popover`.
 */

import type { Scope } from "../../core/scope";
import { registerFonts } from "./fonts";
import type { LassoFontBuffer } from "./fonts";
import { placeHost } from "./placement";
import { adoptStyles } from "./style-adopter";

const HOST_TAG = "lasso-overlay";
const ROOT_CLASS = "v2-root";
const HIDDEN_ATTRIBUTE = "data-lasso-hidden";
const HUD_SELECTOR = "[data-lasso-hud]";
const DEFAULT_HUD_SHADOW_TOP_PX = 16;
const DEFAULT_DPR = 1;

export interface MountOverlayOptions {
  readonly cssText: string;
  readonly doc?: Document | undefined;
  readonly fonts?: readonly LassoFontBuffer[] | undefined;
  readonly preferDialogParent?: boolean | undefined;
  readonly renderView: (rootEl: HTMLElement) => (() => void) | undefined;
  readonly scope: Scope;
  readonly win?: Window | undefined;
}

export interface OverlayHostHandle {
  readonly dispose: () => Promise<void>;
  readonly host: HTMLElement;
  readonly measureHudBand: (shadowTopPx?: number) => number;
  readonly ok: true;
  readonly rootEl: HTMLDivElement;
  readonly setCaptureHidden: (on: boolean) => void;
}

export type OverlayMountResult =
  | OverlayHostHandle
  | { readonly ok: false; readonly reason: "styles-blocked" };

/**
 * Mount the overlay host and render its view. Failure to apply any style
 * mechanism is reported instead of mounting an unstyled overlay.
 */
export const mountOverlay = (
  options: MountOverlayOptions
): OverlayMountResult => {
  const doc = options.doc ?? document;
  const win = options.win ?? doc.defaultView ?? undefined;
  const host = doc.createElement(HOST_TAG);
  const shadow = host.attachShadow({ mode: "closed" });
  const adoption = adoptStyles({
    cssText: options.cssText,
    doc,
    shadow,
    win,
  });

  if (!adoption.ok) {
    return { ok: false, reason: "styles-blocked" };
  }

  const rootEl = doc.createElement("div");
  rootEl.className = ROOT_CLASS;
  const placement = placeHost({
    doc,
    host,
    preferDialogParent: options.preferDialogParent,
    scope: options.scope,
  });

  try {
    registerFonts({
      buffers: options.fonts,
      doc,
      scope: options.scope,
    });
    shadow.append(rootEl);
    const disposeView = options.renderView(rootEl);
    if (typeof disposeView === "function") {
      options.scope.defer(disposeView);
    }
  } catch (error) {
    placement.dispose();
    throw error;
  }

  const setCaptureHidden = (on: boolean): void => {
    if (on) {
      host.setAttribute(HIDDEN_ATTRIBUTE, "");
      return;
    }
    host.removeAttribute(HIDDEN_ATTRIBUTE);
  };

  const measureHudBand = (
    shadowTopPx: number = DEFAULT_HUD_SHADOW_TOP_PX
  ): number => {
    const hud = rootEl.querySelector<HTMLElement>(HUD_SELECTOR);
    if (hud === null) {
      return 0;
    }

    const rect = hud.getBoundingClientRect();
    const viewportHeight = win?.innerHeight ?? doc.documentElement.clientHeight;
    const dpr = win?.devicePixelRatio ?? DEFAULT_DPR;
    const band = Math.ceil((viewportHeight - rect.top + shadowTopPx) * dpr);
    return Number.isFinite(band) ? Math.max(0, band) : 0;
  };

  return {
    dispose: () => options.scope.close(),
    host,
    measureHudBand,
    ok: true,
    rootEl,
    setCaptureHidden,
  };
};
