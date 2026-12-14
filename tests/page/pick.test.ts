// @vitest-environment happy-dom

import { beforeEach, describe, expect, it } from "vitest";

import {
  DRAG_THRESHOLD_PX,
  MIN_SELECTION_PX,
  createPickSet,
  meetsMinimumSelection,
  passesDragThreshold,
  resolvePickTarget,
} from "../../src/page/pick";

interface RectSpec {
  readonly height: number;
  readonly width: number;
  readonly x: number;
  readonly y: number;
}

const setRect = (el: Element, spec: RectSpec): void => {
  const rect = {
    bottom: spec.y + spec.height,
    height: spec.height,
    left: spec.x,
    right: spec.x + spec.width,
    top: spec.y,
    width: spec.width,
    x: spec.x,
    y: spec.y,
  } as unknown as DOMRect;

  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => rect,
  });
};

const makeElement = (spec: RectSpec, tag = "div"): HTMLElement => {
  const el = document.createElement(tag);
  document.body.append(el);
  setRect(el, spec);
  return el;
};

const installStack = (stack: Element[]): void => {
  Object.defineProperty(document, "elementsFromPoint", {
    configurable: true,
    value: () => stack,
  });
};

describe("page/pick", () => {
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
  });

  it("[I8] prefers a media element over an eligible wrapper", () => {
    const wrapper = makeElement({ height: 80, width: 200, x: 10, y: 10 });
    const image = makeElement({ height: 200, width: 300, x: 10, y: 10 }, "img");
    installStack([wrapper, image]);

    expect(resolvePickTarget(20, 20, null)).toBe(image);
  });

  it("[I8] skips layout shells and the html and body elements", () => {
    const shell = makeElement({ height: 760, width: 1000, x: 0, y: 0 });
    const content = makeElement({ height: 100, width: 200, x: 100, y: 100 });
    installStack([content, shell, document.body, document.documentElement]);

    expect(resolvePickTarget(150, 150, null)).toBe(content);
  });

  it("[I8] promotes a tiny inline target up to two levels", () => {
    const outer = makeElement({ height: 60, width: 120, x: 10, y: 10 });
    const first = makeElement({ height: 30, width: 40, x: 10, y: 10 }, "span");
    const second = makeElement({ height: 14, width: 18, x: 10, y: 10 }, "span");
    const leaf = makeElement({ height: 8, width: 10, x: 10, y: 10 }, "span");

    outer.append(first);
    first.append(second);
    second.append(leaf);
    installStack([leaf]);

    expect(resolvePickTarget(12, 12, null)).toBe(first);
  });

  it("[I8] keeps the 12px selection and 4px drag minimums", () => {
    expect([
      MIN_SELECTION_PX,
      DRAG_THRESHOLD_PX,
      meetsMinimumSelection({ height: 20, width: 11 }),
      meetsMinimumSelection({ height: 11, width: 20 }),
      meetsMinimumSelection({ height: 12, width: 12 }),
      passesDragThreshold({ x: 0, y: 0 }, { x: 3, y: 0 }),
      passesDragThreshold({ x: 0, y: 0 }, { x: 0, y: 3 }),
      passesDragThreshold({ x: 0, y: 0 }, { x: 4, y: 0 }),
    ]).toStrictEqual([12, 4, false, false, true, false, false, true]);
  });

  it("picks through a transparent cover without preferring unrelated media behind the message", () => {
    const cover = makeElement({ height: 420, width: 560, x: 0, y: 0 });
    cover.style.backgroundColor = "rgba(0, 0, 0, 0)";
    cover.style.backgroundImage = "none";
    const bubble = makeElement(
      { height: 112, width: 272, x: 32, y: 32 },
      "article"
    );
    const icon = makeElement({ height: 16, width: 16, x: 40, y: 40 }, "img");
    installStack([cover, bubble]);
    expect(resolvePickTarget(100, 100, null)).toBe(cover);
    expect(resolvePickTarget(100, 100, null, true)).toBe(bubble);
    installStack([cover, bubble, icon]);
    expect(resolvePickTarget(42, 42, null)).toBe(icon);
    expect(resolvePickTarget(42, 42, null, true)).toBe(bubble);
  });

  it("keeps a tiny inline hit instead of promoting it in deep mode", () => {
    const message = makeElement({ height: 64, width: 128, x: 0, y: 0 });
    const text = makeElement({ height: 10, width: 14, x: 0, y: 0 }, "span");
    text.textContent = "Hi";
    message.append(text);
    installStack([text, message]);
    expect(resolvePickTarget(5, 5, null)).toBe(message);
    expect(resolvePickTarget(5, 5, null, true)).toBe(text);
  });

  it("finds visible pointer-inert children only at the pointer", () => {
    const panel = makeElement({ height: 420, width: 560, x: 0, y: 0 });
    const reply = makeElement({ height: 112, width: 272, x: 100, y: 100 });
    reply.style.pointerEvents = "none";
    panel.append(reply);
    installStack([panel]);
    expect(resolvePickTarget(100, 100, null)).toBe(panel);
    expect(resolvePickTarget(100, 100, null, true)).toBe(reply);
    expect(resolvePickTarget(372, 100, null, true)).toBe(panel);
    expect(resolvePickTarget(100, 100, reply, true)).toBe(panel);
  });

  it("descends nested open roots but never enters Lasso or returns document roots", () => {
    const rect = { height: 100, width: 120, x: 0, y: 0 };
    const host = makeElement(rect);
    const outer = makeElement(rect);
    const inner = makeElement(rect);
    const message = makeElement(rect, "article");
    for (const [parent, child] of [
      [outer, inner],
      [inner, message],
    ] as const) {
      const root = parent.attachShadow({ mode: "open" });
      root.append(child);
      Object.defineProperty(root, "elementsFromPoint", {
        value: () => [host, child, parent, document.body],
      });
    }
    installStack([host, outer]);
    expect(resolvePickTarget(10, 10, host)).toBe(outer);
    expect(resolvePickTarget(10, 10, host, true)).toBe(message);
    installStack([host, document.body, document.documentElement]);
    expect(resolvePickTarget(10, 10, host, true)).toBeNull();
  });

  it("[I8] never returns the host or anything inside it", () => {
    const host = makeElement({ height: 400, width: 400, x: 0, y: 0 });
    const inner = makeElement({ height: 100, width: 100, x: 0, y: 0 }, "span");
    host.append(inner);
    const page = makeElement({ height: 120, width: 300, x: 50, y: 50 });

    installStack([inner, host, page]);
    expect(resolvePickTarget(60, 60, host)).toBe(page);

    installStack([inner, host]);
    expect(resolvePickTarget(10, 10, host)).toBeNull();
  });

  it("[I8] unions picked elements and ignores empty selections", () => {
    const first = makeElement({ height: 50, width: 100, x: 10, y: 20 });
    const second = makeElement({ height: 50, width: 50, x: 300, y: 200 });
    const set = createPickSet();

    expect([set.unionRect(), set.count()]).toStrictEqual([null, 0]);

    set.add(first);
    set.add(second);

    expect({
      count: set.count(),
      elements: set.elements(),
      hasFirst: set.has(first),
      union: set.unionRect(),
    }).toStrictEqual({
      count: 2,
      elements: [first, second],
      hasFirst: true,
      union: { height: 230, width: 340, x: 10, y: 20 },
    });

    set.toggle(first);
    expect({ count: set.count(), hasFirst: set.has(first) }).toStrictEqual({
      count: 1,
      hasFirst: false,
    });

    set.toggle(first);
    expect(set.has(first)).toBeTruthy();

    set.clear();
    expect([set.count(), set.unionRect()]).toStrictEqual([0, null]);
  });
});
