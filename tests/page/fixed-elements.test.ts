// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";

import { Scope } from "../../src/core/scope";
import { createFreezer } from "../../src/page/fixed-elements";
import { createStyleLedger } from "../../src/page/style-ledger";

interface RectSpec {
  readonly height?: number;
  readonly width?: number;
  readonly x?: number;
  readonly y?: number;
}

const setRect = (el: Element, spec: RectSpec): void => {
  const x = spec.x ?? 0;
  const y = spec.y ?? 0;
  const width = spec.width ?? 100;
  const height = spec.height ?? 40;
  const rect = {
    bottom: y + height,
    height,
    left: x,
    right: x + width,
    top: y,
    width,
    x,
    y,
  } as unknown as DOMRect;

  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => rect,
  });
};

const makeElement = (tag = "div"): HTMLElement => {
  const el = document.createElement(tag);
  document.body.append(el);
  return el;
};

const setup = () => {
  const scope = new Scope();
  const ledger = createStyleLedger(scope);
  const host = document.createElement("lasso-overlay");
  document.body.append(host);
  const freezer = createFreezer({ exclude: host, ledger });
  return { freezer, host, ledger, scope };
};

describe("page/fixed-elements", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1000,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 800,
    });
    window.scrollTo(0, 0);
  });

  it("[I3] releases sticky offsets without removing the containing block", async () => {
    const { freezer, scope } = setup();
    const el = makeElement("header");
    el.style.setProperty("position", "sticky");
    el.style.setProperty("top", "12px", "important");
    el.style.setProperty("right", "3px");
    el.style.setProperty("bottom", "0px");
    el.style.setProperty("left", "5%");
    const original = el.style.cssText;

    freezer.pin();

    expect(el.style.position).toBe("sticky");
    for (const side of ["top", "right", "bottom", "left"]) {
      expect(el.style.getPropertyValue(side)).toBe("auto");
      expect(el.style.getPropertyPriority(side)).toBe("important");
    }

    await scope.close();
    expect(el.style.cssText).toBe(original);
  });

  it("[I4] restores overlapping sticky offsets in cascade order", async () => {
    const { freezer, ledger, scope } = setup();
    const el = makeElement();
    el.style.setProperty("position", "sticky");
    el.style.setProperty("top", "1px", "important");
    el.style.setProperty("inset-block-start", "2px", "important");
    const set = vi.spyOn(ledger, "set");

    freezer.pin();

    expect(set.mock.calls.map(([, property]) => property)).toStrictEqual([
      "inset-block-start",
      "top",
    ]);
    await scope.close();
    expect(el.style.top).toBe("1px");
    expect(el.style.getPropertyValue("inset-block-start")).toBe("2px");
  });

  it("[I4] restores a variable-backed inset as one declaration", async () => {
    const { freezer, scope } = setup();
    const el = makeElement();
    el.style.setProperty("position", "sticky");
    el.style.setProperty("--offsets", "12px 0px");
    el.style.setProperty("inset", "var(--offsets)", "important");

    freezer.pin();
    expect(el.style.getPropertyValue("inset")).toBe("auto");

    await scope.close();
    expect(el.style.getPropertyValue("inset")).toBe("var(--offsets)");
    expect(el.style.getPropertyPriority("inset")).toBe("important");
  });

  it("[I5] releases only sticky offsets rewritten between sweeps", async () => {
    const { freezer, ledger, scope } = setup();
    const set = vi.spyOn(ledger, "set");
    const el = makeElement();
    el.style.setProperty("position", "sticky");
    el.style.setProperty("top", "0px");

    freezer.pin();
    set.mockClear();
    window.scrollTo(0, 200);
    freezer.pin();
    expect(set).not.toHaveBeenCalled();

    el.style.setProperty("top", "24px");
    el.style.setProperty("color", "blue");
    freezer.pin();
    expect(set).toHaveBeenCalledExactlyOnceWith(el, "top", "auto", "important");

    await scope.close();
    expect(el.style.top).toBe("0px");
    expect(el.style.bottom).toBe("");
    expect(el.style.color).toBe("blue");
  });

  it("[I3] pins a fixed element at the top to its document position", async () => {
    const { freezer, scope } = setup();
    const el = makeElement();
    el.style.setProperty("position", "fixed");
    setRect(el, { height: 40, width: 100, x: 10, y: 20 });

    freezer.pin();

    expect({
      height: el.style.getPropertyValue("height"),
      left: el.style.getPropertyValue("left"),
      marginBottom: el.style.getPropertyValue("margin-bottom"),
      marginLeft: el.style.getPropertyValue("margin-left"),
      marginRight: el.style.getPropertyValue("margin-right"),
      marginTop: el.style.getPropertyValue("margin-top"),
      position: el.style.getPropertyValue("position"),
      positionPriority: el.style.getPropertyPriority("position"),
      top: el.style.getPropertyValue("top"),
      width: el.style.getPropertyValue("width"),
    }).toStrictEqual({
      height: "40px",
      left: "10px",
      marginBottom: "0px",
      marginLeft: "0px",
      marginRight: "0px",
      marginTop: "0px",
      position: "absolute",
      positionPriority: "important",
      top: "20px",
      width: "100px",
    });

    await scope.close();
  });

  it("[I3] pins against the nearest containing block", async () => {
    const { freezer, scope } = setup();
    const parent = makeElement();
    parent.style.setProperty("position", "relative");
    parent.style.setProperty("border-top-width", "5px");
    parent.style.setProperty("border-left-width", "3px");
    setRect(parent, { height: 400, width: 600, x: 50, y: 100 });

    const el = document.createElement("div");
    el.style.setProperty("position", "fixed");
    parent.append(el);
    setRect(el, { height: 40, width: 100, x: 60, y: 110 });

    freezer.pin();

    expect(el.style.getPropertyValue("top")).toBe("5px");
    expect(el.style.getPropertyValue("left")).toBe("7px");

    await scope.close();
  });

  it("[I3] hides a fixed element first seen after scrolling", async () => {
    const { freezer, scope } = setup();
    const el = makeElement();
    el.style.setProperty("position", "fixed");
    setRect(el, { height: 40, width: 100 });
    window.scrollTo(0, 120);

    freezer.pin();

    expect(el.style.getPropertyValue("visibility")).toBe("hidden");
    expect(el.style.getPropertyPriority("visibility")).toBe("important");

    await scope.close();
  });

  it("[I3] hides a scrim covering at least 85% of the viewport", async () => {
    const { freezer, scope } = setup();
    const el = makeElement();
    el.style.setProperty("position", "fixed");
    setRect(el, { height: 700, width: 900 });

    freezer.pin();

    expect(el.style.getPropertyValue("visibility")).toBe("hidden");

    await scope.close();
  });

  it("[I3] hides a bottom-anchored floating element", async () => {
    const { freezer, scope } = setup();
    const el = makeElement();
    el.style.setProperty("position", "fixed");
    setRect(el, { height: 30, width: 200, y: 760 });

    freezer.pin();

    expect(el.style.getPropertyValue("visibility")).toBe("hidden");

    await scope.close();
  });

  it("[I3] picks up an element that turns fixed after a later sweep", async () => {
    const { freezer, scope } = setup();
    const nav = makeElement("nav");
    nav.style.setProperty("position", "relative");
    setRect(nav, { height: 60, width: 1000 });

    freezer.pin();
    expect(nav.style.getPropertyValue("position")).toBe("relative");

    nav.style.setProperty("position", "fixed");
    window.scrollTo(0, 200);
    freezer.pin();

    expect(nav.style.getPropertyValue("visibility")).toBe("hidden");

    await scope.close();
  });

  it("[I4] excludes the host by identity and never writes to it", async () => {
    const { freezer, host, ledger, scope } = setup();
    host.style.setProperty("position", "fixed");
    host.style.setProperty("visibility", "visible", "important");
    setRect(host, { height: 800, width: 1000 });
    const computedStyle = vi.spyOn(window, "getComputedStyle");

    freezer.pin();

    expect(host.style.getPropertyValue("visibility")).toBe("visible");
    expect(ledger.size()).toBe(0);
    for (const call of computedStyle.mock.calls) {
      expect(call[0]).not.toBe(host);
    }

    await scope.close();
  });

  it("[I3] traverses open shadow roots", async () => {
    const { freezer, scope } = setup();
    const wrapper = makeElement();
    const root = wrapper.attachShadow({ mode: "open" });
    const inner = document.createElement("div");
    inner.style.setProperty("position", "fixed");
    root.append(inner);
    setRect(inner, { height: 40, width: 100 });

    freezer.pin();

    expect(inner.style.getPropertyValue("position")).toBe("absolute");
    expect(inner.style.getPropertyValue("width")).toBe("100px");

    await scope.close();
  });

  it("[I4] restores the page's declarations semantically", async () => {
    const { freezer, scope } = setup();
    const el = makeElement();
    el.style.setProperty("position", "fixed", "important");
    el.style.setProperty("top", "5px", "important");
    el.style.setProperty("margin-top", "9px");
    el.style.setProperty("color", "red");
    setRect(el, { height: 40, width: 100, x: 10, y: 20 });

    freezer.pin();
    el.style.setProperty("color", "blue");

    expect(el.style.getPropertyValue("width")).toBe("100px");

    await scope.close();

    expect({
      color: el.style.getPropertyValue("color"),
      height: el.style.getPropertyValue("height"),
      left: el.style.getPropertyValue("left"),
      marginTop: el.style.getPropertyValue("margin-top"),
      position: el.style.getPropertyValue("position"),
      positionPriority: el.style.getPropertyPriority("position"),
      top: el.style.getPropertyValue("top"),
      topPriority: el.style.getPropertyPriority("top"),
      visibility: el.style.getPropertyValue("visibility"),
      width: el.style.getPropertyValue("width"),
    }).toStrictEqual({
      color: "blue",
      height: "",
      left: "",
      marginTop: "9px",
      position: "fixed",
      positionPriority: "important",
      top: "5px",
      topPriority: "important",
      visibility: "",
      width: "",
    });
  });
});
