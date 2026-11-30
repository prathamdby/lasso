// @vitest-environment happy-dom

import { afterEach, describe, expect, it } from "vitest";

import type {
  AdoptStylesShadow,
  XrayStyleSheetArray,
} from "../../src/ui/host/style-adopter";
import {
  adoptStyles,
  STYLE_PROBE_ATTRIBUTE,
  STYLE_PROBE_VALUE,
} from "../../src/ui/host/style-adopter";

const hosts: HTMLElement[] = [];

const createShadow = (): ShadowRoot => {
  const host = document.createElement("div");
  document.documentElement.append(host);
  hosts.push(host);
  return host.attachShadow({ mode: "closed" });
};

const xrayError = (): Error =>
  new Error("Accessing from Xray wrapper is not supported");

describe("overlay style adoption", () => {
  afterEach(() => {
    for (const host of hosts) {
      host.remove();
    }
    hosts.length = 0;
  });

  it("adopts a constructable sheet through push", () => {
    const shadow = createShadow();

    const result = adoptStyles({
      cssText: ":host { display: block; }",
      shadow,
    });

    expect(result).toStrictEqual({ method: "adopted", ok: true });
    expect(shadow.adoptedStyleSheets).toHaveLength(1);
    expect(shadow.querySelector(`[${STYLE_PROBE_ATTRIBUTE}]`)).toBeNull();
  });

  it("verifies a detached host and leaves it uninserted", () => {
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "closed" });

    const result = adoptStyles({
      cssText: ":host { display: block; }",
      shadow,
    });

    expect(result).toStrictEqual({ method: "adopted", ok: true });
    expect(host.isConnected).toBeFalsy();
  });

  it("assigns adoptedStyleSheets when push is unavailable", () => {
    const original: XrayStyleSheetArray = [];
    Object.defineProperty(original, "push", {
      configurable: true,
      value: undefined,
    });
    let sheets: XrayStyleSheetArray = original;
    const fakeShadow: AdoptStylesShadow = {
      get adoptedStyleSheets() {
        return sheets;
      },
      set adoptedStyleSheets(value) {
        sheets = value;
      },
      append: () => {},
      ownerDocument: document,
    };

    const result = adoptStyles({
      cssText: ":host { display: block; }",
      readProperty: () => STYLE_PROBE_VALUE,
      shadow: fakeShadow,
    });

    expect(result).toStrictEqual({ method: "adopted", ok: true });
    expect(sheets).not.toBe(original);
    expect(sheets).toHaveLength(1);
  });

  it("pushes through wrappedJSObject when the Xray push throws", () => {
    const wrapped: CSSStyleSheet[] = [];
    const xraySheets: XrayStyleSheetArray = [];
    xraySheets.push = () => {
      throw xrayError();
    };
    Object.defineProperty(xraySheets, "wrappedJSObject", {
      configurable: true,
      value: wrapped,
    });
    const appended: (Node | string)[] = [];
    const fakeShadow: AdoptStylesShadow = {
      adoptedStyleSheets: xraySheets,
      append: (...nodes) => {
        appended.push(...nodes);
      },
      ownerDocument: document,
    };

    const result = adoptStyles({
      cssText: ":host { display: block; }",
      readProperty: () => (wrapped.length > 0 ? STYLE_PROBE_VALUE : ""),
      shadow: fakeShadow,
    });

    expect(result).toStrictEqual({ method: "wrapped-js", ok: true });
    expect(wrapped).toHaveLength(1);
    expect(xraySheets).toHaveLength(0);
    expect(appended).toHaveLength(1);
  });

  it("falls back to a style element when constructable sheets are unavailable", () => {
    const shadow = createShadow();

    const result = adoptStyles({
      createSheet: () => {
        throw new TypeError("CSSStyleSheet is not constructable");
      },
      cssText: ":host { display: block; }",
      shadow,
    });

    expect(result).toStrictEqual({ method: "style-tag", ok: true });
    const style = shadow.querySelector("style");
    expect(style).not.toBeNull();
    expect(style?.textContent).toContain(STYLE_PROBE_ATTRIBUTE);
  });

  it("reports styles-blocked when the sentinel rule never applies", () => {
    const shadow = createShadow();

    const result = adoptStyles({
      cssText: ":host { display: block; }",
      readProperty: () => "",
      shadow,
    });

    expect(result).toStrictEqual({
      ok: false,
      reason: "styles-blocked",
    });
    expect(shadow.querySelector(`[${STYLE_PROBE_ATTRIBUTE}]`)).toBeNull();
  });
});
