// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";

import { Scope } from "../../src/core/scope";
import type {
  MountOverlayOptions,
  OverlayHostHandle,
  OverlayMountResult,
} from "../../src/ui/host/host";
import { mountOverlay } from "../../src/ui/host/host";

const CSS_TEXT = ":host { display: block; } .v2-root { color: red; }";
const HIDDEN_ATTRIBUTE = "data-lasso-hidden";

const scopes: Scope[] = [];

const requireHandle = (result: OverlayMountResult): OverlayHostHandle => {
  if (!result.ok) {
    throw new Error("expected the overlay to mount");
  }
  return result;
};

const mount = (
  options: Omit<MountOverlayOptions, "scope">
): OverlayHostHandle => {
  const scope = new Scope();
  scopes.push(scope);
  return requireHandle(mountOverlay({ ...options, scope }));
};

describe("overlay host", () => {
  afterEach(async () => {
    await Promise.all(scopes.map((scope) => scope.close()));
    scopes.length = 0;
    for (const overlay of document.querySelectorAll("lasso-overlay")) {
      overlay.remove();
    }
    for (const dialog of document.querySelectorAll("dialog")) {
      dialog.remove();
    }
    vi.restoreAllMocks();
  });

  it("uses a closed shadow root with no inline host style", async () => {
    const handle = mount({
      cssText: CSS_TEXT,
      renderView: (root) => {
        root.innerHTML = '<button type="button">Save</button>';
        return () => {};
      },
    });

    expect({
      hasButton: handle.rootEl.querySelector("button") !== null,
      parent: handle.host.parentElement,
      popover: handle.host.getAttribute("popover"),
      rootClass: handle.rootEl.className,
      shadowRoot: handle.host.shadowRoot,
      style: handle.host.getAttribute("style"),
      tag: handle.host.tagName,
    }).toStrictEqual({
      hasButton: true,
      parent: document.documentElement,
      popover: "manual",
      rootClass: "v2-root",
      shadowRoot: null,
      style: null,
      tag: "LASSO-OVERLAY",
    });

    await handle.dispose();

    expect(handle.host.isConnected).toBeFalsy();
  });

  it("toggles capture hiding through the attribute only", async () => {
    const handle = mount({ cssText: CSS_TEXT, renderView: () => () => {} });

    handle.setCaptureHidden(true);
    const hiddenState = {
      attribute: handle.host.getAttribute(HIDDEN_ATTRIBUTE),
      style: handle.host.getAttribute("style"),
    };
    handle.setCaptureHidden(true);
    const repeatedAttribute = handle.host.getAttribute(HIDDEN_ATTRIBUTE);
    handle.setCaptureHidden(false);
    const shownState = {
      attribute: handle.host.hasAttribute(HIDDEN_ATTRIBUTE),
      style: handle.host.getAttribute("style"),
    };

    expect(hiddenState).toStrictEqual({ attribute: "", style: null });
    expect(repeatedAttribute).toBe("");
    expect(shownState).toStrictEqual({ attribute: false, style: null });

    await handle.dispose();
  });

  it("restores focus to the page element focused before mount", async () => {
    const button = document.createElement("button");
    button.type = "button";
    document.documentElement.append(button);
    button.focus();
    expect(document.activeElement).toBe(button);

    const handle = mount({ cssText: CSS_TEXT, renderView: () => () => {} });
    await handle.dispose();

    expect(document.activeElement).toBe(button);
    button.remove();
  });

  it("measures the HUD band from the shadow root and reports zero without a HUD", async () => {
    const handle = mount({
      cssText: CSS_TEXT,
      renderView: (root) => {
        const hud = document.createElement("div");
        hud.dataset.lassoHud = "";
        vi.spyOn(hud, "getBoundingClientRect").mockReturnValue(
          new DOMRect(0, 100, 120, 36)
        );
        root.append(hud);
        return () => {};
      },
    });
    const dpr = window.devicePixelRatio;
    const viewportHeight = window.innerHeight;
    const expected = Math.ceil((viewportHeight - 100 + 16) * dpr);
    const expectedWithShadow = Math.ceil((viewportHeight - 100 + 24) * dpr);

    expect(handle.measureHudBand()).toBe(expected);
    expect(handle.measureHudBand(24)).toBe(expectedWithShadow);

    for (const hud of handle.rootEl.querySelectorAll("[data-lasso-hud]")) {
      hud.remove();
    }
    expect(handle.measureHudBand()).toBe(0);

    await handle.dispose();
  });

  it("reparents out of a modal dialog when the dialog closes", async () => {
    const dialog = document.createElement("dialog");
    const focusTarget = document.createElement("button");
    focusTarget.type = "button";
    dialog.append(focusTarget);
    document.documentElement.append(dialog);
    dialog.showModal();
    focusTarget.focus();

    const handle = mount({
      cssText: CSS_TEXT,
      preferDialogParent: true,
      renderView: () => () => {},
    });

    expect(handle.host.parentElement).toBe(dialog);
    expect(handle.host.getAttribute("style")).toBeNull();

    dialog.close();

    expect(handle.host.parentElement).toBe(document.documentElement);
    expect(handle.host.getAttribute("style")).toBeNull();

    await handle.dispose();
  });

  it("removes the dialog close listener on dispose", async () => {
    const dialog = document.createElement("dialog");
    document.documentElement.append(dialog);
    dialog.showModal();
    const addListener = vi.spyOn(dialog, "addEventListener");
    const removeListener = vi.spyOn(dialog, "removeEventListener");

    const handle = mount({
      cssText: CSS_TEXT,
      preferDialogParent: true,
      renderView: () => () => {},
    });
    const closeRegistration = addListener.mock.calls.find(
      ([type]) => type === "close"
    );
    expect(closeRegistration).toBeDefined();
    const closeListener = closeRegistration?.[1];

    await handle.dispose();

    const removed = removeListener.mock.calls.some(
      ([type, listener]) => type === "close" && listener === closeListener
    );
    expect(removed).toBeTruthy();
  });

  it("disposes the rendered view with the host", async () => {
    const disposeView = vi.fn<() => void>();
    const handle = mount({
      cssText: CSS_TEXT,
      renderView: () => disposeView,
    });

    await handle.dispose();

    expect(disposeView).toHaveBeenCalledOnce();
  });

  it("reports styles-blocked without inserting the host", () => {
    vi.spyOn(window, "getComputedStyle").mockReturnValue({
      getPropertyValue: () => "",
    } as unknown as CSSStyleDeclaration);
    const scope = new Scope();
    scopes.push(scope);

    const result = mountOverlay({
      cssText: CSS_TEXT,
      renderView: () => () => {},
      scope,
    });

    expect(result).toStrictEqual({
      ok: false,
      reason: "styles-blocked",
    });
    expect(document.querySelector("lasso-overlay")).toBeNull();
  });
});
