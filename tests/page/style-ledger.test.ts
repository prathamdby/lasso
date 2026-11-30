// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";

import { Scope } from "../../src/core/scope";
import { createStyleLedger } from "../../src/page/style-ledger";

const makeElement = (): HTMLElement => {
  const el = document.createElement("div");
  document.body.append(el);
  return el;
};

describe("page/style-ledger", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("[I4] restores the original value and priority", async () => {
    const scope = new Scope();
    const ledger = createStyleLedger(scope);
    const el = makeElement();

    el.style.setProperty("position", "fixed", "important");
    ledger.set(el, "position", "absolute", "important");
    ledger.set(el, "top", "12px", "important");

    expect(el.style.getPropertyValue("position")).toBe("absolute");

    await scope.close();

    expect(el.style.getPropertyValue("position")).toBe("fixed");
    expect(el.style.getPropertyPriority("position")).toBe("important");
    expect(el.style.getPropertyValue("top")).toBe("");
    expect(el.style.getPropertyPriority("top")).toBe("");
  });

  it("[I4] removes properties that were absent before capture", async () => {
    const scope = new Scope();
    const ledger = createStyleLedger(scope);
    const el = makeElement();

    ledger.set(el, "width", "100px", "important");
    ledger.set(el, "height", "50px", "important");

    await scope.close();

    expect(el.style.getPropertyValue("width")).toBe("");
    expect(el.style.getPropertyValue("height")).toBe("");
  });

  it("[I4] restores in reverse write order, exactly once", () => {
    const scope = new Scope();
    const ledger = createStyleLedger(scope);
    const first = makeElement();
    const second = makeElement();
    const firstRemove = vi.spyOn(first.style, "removeProperty");
    const secondRemove = vi.spyOn(second.style, "removeProperty");

    ledger.set(first, "top", "1px");
    ledger.set(second, "top", "2px");
    firstRemove.mockClear();
    secondRemove.mockClear();

    ledger.restore();

    expect(firstRemove).toHaveBeenCalledOnce();
    expect(secondRemove).toHaveBeenCalledOnce();
    const firstOrder = firstRemove.mock.invocationCallOrder.at(0) ?? 0;
    const secondOrder = secondRemove.mock.invocationCallOrder.at(0) ?? 0;
    expect(secondOrder).toBeLessThan(firstOrder);

    void scope.close();
  });

  it("[I4] leaves unrelated page edits made during capture alone", async () => {
    const scope = new Scope();
    const ledger = createStyleLedger(scope);
    const el = makeElement();

    el.style.setProperty("color", "red");
    ledger.set(el, "top", "0px", "important");
    el.style.setProperty("color", "blue");
    el.style.setProperty("background-color", "black");

    await scope.close();

    expect(el.style.getPropertyValue("color")).toBe("blue");
    expect(el.style.getPropertyValue("background-color")).toBe("black");
    expect(el.style.getPropertyValue("top")).toBe("");
  });

  it("[I4] restores margin longhands without clearing each other", async () => {
    const scope = new Scope();
    const ledger = createStyleLedger(scope);
    const el = makeElement();

    el.style.setProperty("margin-bottom", "9px");
    ledger.set(el, "margin-top", "0px", "important");
    ledger.set(el, "margin-right", "0px", "important");
    ledger.set(el, "margin-left", "0px", "important");

    expect(ledger.size()).toBe(3);

    await scope.close();

    expect(el.style.getPropertyValue("margin-bottom")).toBe("9px");
    expect(el.style.getPropertyValue("margin-top")).toBe("");
    expect(el.style.getPropertyValue("margin-right")).toBe("");
    expect(el.style.getPropertyValue("margin-left")).toBe("");
  });

  it("[I4] never restores twice", () => {
    const scope = new Scope();
    const ledger = createStyleLedger(scope);
    const el = makeElement();
    const set = vi.spyOn(el.style, "setProperty");
    const remove = vi.spyOn(el.style, "removeProperty");

    ledger.set(el, "top", "1px");
    ledger.restore();
    set.mockClear();
    remove.mockClear();

    ledger.restore();

    expect(set).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();

    void scope.close();
  });

  it("[I4] restores a temporary measurement write without logging it", () => {
    const scope = new Scope();
    const ledger = createStyleLedger(scope);
    const el = makeElement();

    el.style.setProperty("transform", "scale(2)");

    const result = ledger.withTemporary(
      el,
      "transform",
      "none",
      "important",
      () => {
        expect(el.style.getPropertyValue("transform")).toBe("none");
        expect(el.style.getPropertyPriority("transform")).toBe("important");
        return "measured";
      }
    );

    expect(result).toBe("measured");
    expect(el.style.getPropertyValue("transform")).toBe("scale(2)");
    expect(ledger.size()).toBe(0);

    void scope.close();
  });
});
