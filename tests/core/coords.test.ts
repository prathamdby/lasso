import { describe, expect, it } from "vitest";

import {
  deviceRect,
  docRect,
  normalize,
  outset,
  toDevice,
  toDoc,
  toViewport,
  union,
  viewportRect,
} from "../../src/core/coords";

describe("coordinate spaces", () => {
  it("builds rects in every space", () => {
    expect(viewportRect(1, 2, 30, 40)).toStrictEqual({
      height: 40,
      width: 30,
      x: 1,
      y: 2,
    });
    expect(docRect(5, 6, 7, 8)).toStrictEqual({
      height: 8,
      width: 7,
      x: 5,
      y: 6,
    });
    expect(deviceRect(9, 10, 11, 12)).toStrictEqual({
      height: 12,
      width: 11,
      x: 9,
      y: 10,
    });
  });

  it("rejects non-finite and negative rectangles", () => {
    expect(() => viewportRect(Number.NaN, 0, 1, 1)).toThrow(/finite/u);
    expect(() => docRect(0, 0, -1, 1)).toThrow(/negative/u);
    expect(() => deviceRect(0, 0, 1, Number.POSITIVE_INFINITY)).toThrow(
      /finite/u
    );
  });

  it("moves between viewport and document space", () => {
    const view = viewportRect(10, 20, 100, 50);
    const scroll = { x: 300, y: 400 };

    expect(toDoc(view, scroll)).toStrictEqual({
      height: 50,
      width: 100,
      x: 310,
      y: 420,
    });
    expect(toViewport(toDoc(view, scroll), scroll)).toStrictEqual(view);
  });

  it("scales to device pixels without losing fractions", () => {
    const view = viewportRect(10, 20, 100, 50);

    expect(toDevice(view, 2)).toStrictEqual({
      height: 100,
      width: 200,
      x: 20,
      y: 40,
    });
    expect(toDevice(view, 1.5)).toStrictEqual({
      height: 75,
      width: 150,
      x: 15,
      y: 30,
    });
    expect(() => toDevice(view, 0)).toThrow(/greater than zero/u);
  });

  it("unions overlapping and negative rects", () => {
    const result = union([
      viewportRect(-10, 5, 20, 10),
      viewportRect(0, 0, 5, 30),
    ]);

    expect(result).toStrictEqual({
      height: 30,
      width: 20,
      x: -10,
      y: 0,
    });
    expect(union([viewportRect(1, 2, 3, 4)])).toStrictEqual({
      height: 4,
      width: 3,
      x: 1,
      y: 2,
    });
    expect(() => union([])).toThrow(/at least one/u);
  });

  it("normalizes a drag into bounds", () => {
    expect(
      normalize(150, 120, 20, -10, { height: 80, width: 100 })
    ).toStrictEqual({
      height: 80,
      width: 80,
      x: 20,
      y: 0,
    });
    expect(normalize(80, 60, 20, 10, { height: 80, width: 100 })).toStrictEqual(
      {
        height: 50,
        width: 60,
        x: 20,
        y: 10,
      }
    );
    expect(normalize(1, 1, 1, 1, { height: 80, width: 100 })).toStrictEqual({
      height: 0,
      width: 0,
      x: 1,
      y: 1,
    });
  });

  it("rejects a negative or non-finite drag bounds", () => {
    expect(() => normalize(0, 0, 1, 1, { height: 0, width: -1 })).toThrow(
      /negative/u
    );
    expect(() =>
      normalize(Number.NaN, 0, 1, 1, { height: 10, width: 10 })
    ).toThrow(/finite/u);
  });

  it("outsets a rect on every edge", () => {
    expect(
      outset(viewportRect(10, 20, 100, 60), 8, { height: 200, width: 200 })
    ).toStrictEqual({
      height: 76,
      width: 116,
      x: 2,
      y: 12,
    });
  });

  it("clamps an outset rect to its bounds", () => {
    expect(
      outset(viewportRect(90, 80, 20, 10), 8, { height: 100, width: 100 })
    ).toStrictEqual({
      height: 26,
      width: 18,
      x: 82,
      y: 72,
    });
    expect(
      outset(viewportRect(-20, 10, 100, 50), 0, { height: 100, width: 100 }, 0)
    ).toStrictEqual({
      height: 50,
      width: 80,
      x: 0,
      y: 10,
    });
    expect(
      outset(viewportRect(0, 0, 100, 50), 0, { height: 8, width: 10 }, 20)
    ).toStrictEqual({
      height: 8,
      width: 10,
      x: 0,
      y: 0,
    });
  });

  it("rejects invalid outset inputs", () => {
    expect(() =>
      outset(viewportRect(0, 0, 10, 10), -1, { height: 10, width: 10 })
    ).toThrow(/negative/u);
    expect(() =>
      outset(viewportRect(0, 0, 10, 10), 0, { height: 10, width: 10 }, -1)
    ).toThrow(/negative/u);
  });
});
