import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  MAX_CANVAS_AREA,
  MAX_CANVAS_DIM,
  absoluteOffsetFor,
  cropRectForStitch,
  establishesContainingBlock,
  resizeRect,
  screenshotChunks,
  sliceGeometry,
  stitchCanvasFor,
  treatmentFor,
  viewportSizedIndices,
  wholePixelUnit,
} from "../../src/core/geometry";
import type { ChunkSpec, ResizeHandle } from "../../src/core/geometry";

const LEGACY_TITLES_URL = new URL(
  "geometry.legacy-titles.json",
  import.meta.url
);
const TEST_SOURCE_URL = new URL("geometry.test.ts", import.meta.url);
const WHOLE_PIXEL_STEP_LIMIT = 100;

const isStringArray = (value: unknown): value is string[] => {
  if (!Array.isArray(value)) {
    return false;
  }
  return value.every((item: unknown) => typeof item === "string");
};

const readLegacyTitles = (): string[] => {
  const parsed: unknown = JSON.parse(readFileSync(LEGACY_TITLES_URL, "utf-8"));
  if (!isStringArray(parsed)) {
    throw new Error("geometry.legacy-titles.json must be an array of strings");
  }
  return parsed;
};

// Returns every violation instead of throwing, so a property test can assert
// the whole list in one expectation.
const wholePixelChunkProblems = (
  chunks: readonly ChunkSpec[],
  dpr: number,
  maxDevicePx: number,
  pageHeight: number,
  maxOvershoot: number
): string[] => {
  const problems: string[] = [];
  let expectedY = 0;
  for (const { y, height } of chunks) {
    const deviceY = y * dpr;
    const deviceHeight = height * dpr;
    if (Math.abs(deviceY - Math.round(deviceY)) >= 1e-6) {
      problems.push(`y ${y} is not on a whole device pixel`);
    }
    if (Math.abs(deviceHeight - Math.round(deviceHeight)) >= 1e-6) {
      problems.push(`height ${height} is not on a whole device pixel`);
    }
    if (deviceHeight > maxDevicePx + 1e-6) {
      problems.push(`height ${height} exceeds ${maxDevicePx} device pixels`);
    }
    if (y !== expectedY) {
      problems.push(`y ${y} does not continue from ${expectedY}`);
    }
    expectedY = y + height;
  }
  if (expectedY < pageHeight) {
    problems.push(`coverage ends at ${expectedY}, before ${pageHeight}`);
  }
  if (expectedY >= pageHeight + maxOvershoot) {
    problems.push(`coverage ends at ${expectedY}, too far past ${pageHeight}`);
  }
  return problems;
};

const SCREENSHOT_DPRS = [1, 1.25, 1.5, 1.75, 2] as const;

describe("geometry", () => {
  it("stitchCanvasFor allocates the growth allowance", () => {
    // 4000 measured pads to 5000, then scales by dpr 2.
    expect(stitchCanvasFor(4000, 800, 2, 800)).toBe(10_000);
  });

  it("stitchCanvasFor caps the allowance on very long pages", () => {
    expect(stitchCanvasFor(100_000, 800, 1, 800)).toBe(32_767);
  });

  it("stitchCanvasFor clamps to the max dimension", () => {
    expect(stitchCanvasFor(40_000, 800, 1, 800)).toBe(32_767);
  });

  it("stitchCanvasFor clamps to the max area on wide pages", () => {
    expect(stitchCanvasFor(30_000, 800, 1, 16_384)).toBe(16_384);
  });

  it("stitchCanvasFor applies the growth allowance at fractional dpr", () => {
    // 1001 pads to 1251, then scales by 1.5 and rounds.
    expect(stitchCanvasFor(1001, 800, 1.5, 800)).toBe(1877);
  });

  it("stitchCanvasFor applies the area cap after fractional dpr scaling", () => {
    // Padded 36,400 scales to 54,600, above the 22,369 area cap for this width.
    expect(stitchCanvasFor(30_000, 800, 1.5, 12_000)).toBe(22_369);
  });

  it("stitchCanvasFor rounds fractional dpr", () => {
    expect(stitchCanvasFor(1000, 0, 1.5, 800)).toBe(1500);
  });

  it("stitchCanvasFor skips padding when the viewport is unmeasurable", () => {
    expect(stitchCanvasFor(4000, 0, 1, 800)).toBe(4000);
  });

  it("sliceGeometry returns a full slice mid-page", () => {
    expect(sliceGeometry(0, 800, 2400, 1)).toStrictEqual({
      destY: 0,
      srcHeight: 800,
    });
  });

  it("sliceGeometry trims the final short slice", () => {
    expect(sliceGeometry(2000, 800, 2400, 1)).toStrictEqual({
      destY: 2000,
      srcHeight: 400,
    });
  });

  it("sliceGeometry scales both axes by dpr", () => {
    expect(sliceGeometry(2000, 800, 2400, 2)).toStrictEqual({
      destY: 4000,
      srcHeight: 800,
    });
  });

  it("sliceGeometry yields an exact fit when the page is one viewport", () => {
    expect(sliceGeometry(0, 800, 800, 1)).toStrictEqual({
      destY: 0,
      srcHeight: 800,
    });
  });

  it("cropRectForStitch passes a fully contained rect through unchanged", () => {
    const rect = { x: 10, y: 20, width: 100, height: 200 };
    expect(cropRectForStitch(rect, 1000)).toStrictEqual(rect);
  });

  it("cropRectForStitch clamps a rect overhanging the stitched area", () => {
    const rect = { x: 10, y: 900, width: 100, height: 200 };
    expect(cropRectForStitch(rect, 1000)).toStrictEqual({
      x: 10,
      y: 900,
      width: 100,
      height: 100,
    });
  });

  it("cropRectForStitch throws when the rect starts below the capture", () => {
    expect(() =>
      cropRectForStitch({ x: 0, y: 1200, width: 10, height: 10 }, 1000)
    ).toThrow(/below the captured page area/u);
  });

  it("absoluteOffsetFor uses document coordinates without a container", () => {
    expect(absoluteOffsetFor({ x: 40, y: 120 }, null, null)).toStrictEqual({
      top: 120,
      left: 40,
    });
  });

  it("absoluteOffsetFor subtracts the container origin and its border", () => {
    expect(
      absoluteOffsetFor(
        { x: 40, y: 120 },
        { x: 10, y: 100 },
        { top: 2, left: 3 }
      )
    ).toStrictEqual({ top: 18, left: 27 });
  });

  it("treatmentFor pins a fixed navbar", () => {
    expect(
      treatmentFor("fixed", { x: 0, y: 0, width: 1280, height: 64 }, 1280, 800)
    ).toBe("pin");
  });

  it("treatmentFor releases a sticky header to its natural position", () => {
    expect(
      treatmentFor("sticky", { x: 0, y: 0, width: 1280, height: 64 }, 1280, 800)
    ).toBe("release");
  });

  it("treatmentFor releases a sticky sidebar regardless of its size", () => {
    expect(
      treatmentFor(
        "sticky",
        { x: 0, y: 80, width: 240, height: 600 },
        1280,
        800
      )
    ).toBe("release");
  });

  it("treatmentFor hides a full-viewport scrim", () => {
    expect(
      treatmentFor("fixed", { x: 0, y: 0, width: 1280, height: 800 }, 1280, 800)
    ).toBe("hide");
  });

  it("treatmentFor hides a bottom-anchored chat bubble", () => {
    expect(
      treatmentFor(
        "fixed",
        { x: 1180, y: 720, width: 64, height: 64 },
        1280,
        800
      )
    ).toBe("hide");
  });

  it("treatmentFor hides a bottom cookie bar", () => {
    expect(
      treatmentFor(
        "fixed",
        { x: 0, y: 700, width: 1280, height: 100 },
        1280,
        800
      )
    ).toBe("hide");
  });

  it("treatmentFor pins a tall top-anchored bar rather than reading it as floating", () => {
    expect(
      treatmentFor("fixed", { x: 0, y: 0, width: 200, height: 800 }, 1280, 800)
    ).toBe("pin");
  });

  it("treatmentFor pins a fixed element when the viewport is unmeasurable", () => {
    expect(
      treatmentFor("fixed", { x: 0, y: 0, width: 10, height: 10 }, 0, 0)
    ).toBe("pin");
  });

  // A fixed element whose top edge sits exactly at mid-viewport and whose
  // bottom touches the viewport bottom stays pinned. Hiding deletes content
  // silently, pinning leaves it visible and obvious, so the tie goes to
  // pinning.
  it("treatmentFor pins an element whose top edge sits exactly at mid-viewport", () => {
    expect(
      treatmentFor(
        "fixed",
        { x: 0, y: 400, width: 1280, height: 400 },
        1280,
        800
      )
    ).toBe("pin");
  });

  it("treatmentFor hides an element one pixel below mid-viewport", () => {
    expect(
      treatmentFor(
        "fixed",
        { x: 0, y: 401, width: 1280, height: 399 },
        1280,
        800
      )
    ).toBe("hide");
  });

  it("establishesContainingBlock accepts a positioned ancestor", () => {
    expect(establishesContainingBlock({ position: "relative" })).toBeTruthy();
  });

  it("establishesContainingBlock rejects a plain static ancestor", () => {
    expect(
      establishesContainingBlock({
        position: "static",
        transform: "none",
        filter: "none",
        perspective: "none",
        contain: "none",
        willChange: "auto",
      })
    ).toBeFalsy();
  });

  it("establishesContainingBlock accepts each containment keyword", () => {
    const results = ["layout", "paint", "strict", "content"].map((value) =>
      establishesContainingBlock({ position: "static", contain: value })
    );
    expect(results).toStrictEqual([true, true, true, true]);
  });

  it("establishesContainingBlock accepts contain shorthand combinations", () => {
    expect(
      establishesContainingBlock({
        position: "static",
        contain: "size layout",
      })
    ).toBeTruthy();
  });

  it("establishesContainingBlock rejects size-only containment", () => {
    // `contain: size` alone does not establish a containing block.
    expect(
      establishesContainingBlock({ position: "static", contain: "size" })
    ).toBeFalsy();
  });

  it("establishesContainingBlock accepts backdrop-filter", () => {
    expect(
      establishesContainingBlock({
        position: "static",
        backdropFilter: "blur(4px)",
      })
    ).toBeTruthy();
  });

  it("establishesContainingBlock accepts a container-type ancestor", () => {
    expect(
      establishesContainingBlock({
        position: "static",
        containerType: "inline-size",
      })
    ).toBeTruthy();
  });

  it("resizeRect grows from the dragged corner by default", () => {
    expect(
      resizeRect({ x: 100, y: 100, width: 200, height: 100 }, "se", 40, 20)
    ).toStrictEqual({ x: 100, y: 100, width: 240, height: 120 });
  });

  it("resizeRect keeps the opposite corner fixed when dragging north-west", () => {
    expect(
      resizeRect({ x: 100, y: 100, width: 200, height: 100 }, "nw", -20, -10)
    ).toStrictEqual({ x: 80, y: 90, width: 220, height: 110 });
  });

  it("resizeRect uses Alt to grow symmetrically from the center", () => {
    expect(
      resizeRect({ x: 100, y: 100, width: 200, height: 100 }, "se", 20, 10, {
        centered: true,
      })
    ).toStrictEqual({ x: 80, y: 90, width: 240, height: 120 });
  });

  it("resizeRect uses Shift to preserve the starting aspect ratio", () => {
    expect(
      resizeRect({ x: 100, y: 100, width: 200, height: 100 }, "e", 40, 0, {
        preserveAspect: true,
      })
    ).toStrictEqual({ x: 100, y: 90, width: 240, height: 120 });
  });

  it("resizeRect combines Alt and Shift", () => {
    expect(
      resizeRect({ x: 100, y: 100, width: 200, height: 100 }, "se", 20, 10, {
        centered: true,
        preserveAspect: true,
      })
    ).toStrictEqual({ x: 80, y: 90, width: 240, height: 120 });
  });

  it("resizeRect projects corner Shift movement onto the starting aspect ratio", () => {
    expect(
      resizeRect({ x: 100, y: 100, width: 200, height: 100 }, "se", 40, 10, {
        preserveAspect: true,
      })
    ).toStrictEqual({ x: 100, y: 100, width: 240, height: 120 });
  });

  it("resizeRect preserves a right-edge anchor while resizing without modifiers", () => {
    expect(
      resizeRect({ x: 100, y: 100, width: 200, height: 100 }, "w", -20, 0, {
        bounds: { width: 1000, height: 800 },
      })
    ).toStrictEqual({ x: 80, y: 100, width: 220, height: 100 });
  });

  it("resizeRect caps a centered resize at the viewport edge", () => {
    expect(
      resizeRect(
        { x: 100, y: 100, width: 200, height: 100 },
        "se",
        1000,
        1000,
        { centered: true, bounds: { width: 500, height: 400 } }
      )
    ).toStrictEqual({ x: 0, y: 0, width: 400, height: 300 });
  });

  it("establishesContainingBlock accepts transform, filter and perspective", () => {
    expect(
      establishesContainingBlock({ transform: "translateY(4px)" })
    ).toBeTruthy();
    expect(establishesContainingBlock({ filter: "blur(2px)" })).toBeTruthy();
    expect(establishesContainingBlock({ perspective: "400px" })).toBeTruthy();
  });

  it("establishesContainingBlock reads will-change hints", () => {
    expect(
      establishesContainingBlock({
        position: "static",
        willChange: "transform",
      })
    ).toBeTruthy();
    expect(
      establishesContainingBlock({
        position: "static",
        willChange: "opacity",
      })
    ).toBeFalsy();
  });

  it("stitchCanvasFor skips the growth allowance with a fixed height", () => {
    expect(stitchCanvasFor(4000, 800, 2, 800, { fixedHeight: true })).toBe(
      8000
    );
  });

  it("stitchCanvasFor still clamps a fixed height to the max dimension", () => {
    expect(stitchCanvasFor(40_000, 800, 1, 800, { fixedHeight: true })).toBe(
      32_767
    );
  });

  it("treatmentFor hides a fixed element first seen after scrolling", () => {
    expect(
      treatmentFor(
        "fixed",
        { x: 0, y: 0, width: 1280, height: 64 },
        1280,
        800,
        { seenScrolled: true }
      )
    ).toBe("hide");
  });

  it("treatmentFor still releases a sticky element seen after scrolling", () => {
    expect(
      treatmentFor(
        "sticky",
        { x: 0, y: 0, width: 1280, height: 64 },
        1280,
        800,
        { seenScrolled: true }
      )
    ).toBe("release");
  });

  it("treatmentFor pins a fixed navbar when not seen after scrolling", () => {
    expect(
      treatmentFor(
        "fixed",
        { x: 0, y: 0, width: 1280, height: 64 },
        1280,
        800,
        { seenScrolled: false }
      )
    ).toBe("pin");
  });

  it("screenshotChunks splits a page into contiguous chunks at dpr 1", () => {
    expect(screenshotChunks(20_000, 1)).toStrictEqual([
      { y: 0, height: 8192 },
      { y: 8192, height: 8192 },
      { y: 16_384, height: 3616 },
    ]);
  });

  it("screenshotChunks halves the chunk height at dpr 2", () => {
    expect(screenshotChunks(10_000, 2)).toStrictEqual([
      { y: 0, height: 4096 },
      { y: 4096, height: 4096 },
      { y: 8192, height: 1808 },
    ]);
  });

  it("screenshotChunks returns one chunk for a short page", () => {
    expect(screenshotChunks(900, 1)).toStrictEqual([{ y: 0, height: 900 }]);
  });

  it("screenshotChunks keeps whole device pixels at dpr 1", () => {
    const chunks = screenshotChunks(23_456, 1);
    expect(wholePixelChunkProblems(chunks, 1, 8192, 23_456, 4)).toStrictEqual(
      []
    );
  });

  it("screenshotChunks keeps whole device pixels at dpr 1.25", () => {
    const chunks = screenshotChunks(23_456, 1.25);
    expect(
      wholePixelChunkProblems(chunks, 1.25, 8192, 23_456, 4)
    ).toStrictEqual([]);
  });

  it("screenshotChunks keeps whole device pixels at dpr 1.5", () => {
    const chunks = screenshotChunks(23_456, 1.5);
    expect(wholePixelChunkProblems(chunks, 1.5, 8192, 23_456, 4)).toStrictEqual(
      []
    );
  });

  it("screenshotChunks keeps whole device pixels at dpr 1.75", () => {
    const chunks = screenshotChunks(23_456, 1.75);
    expect(
      wholePixelChunkProblems(chunks, 1.75, 8192, 23_456, 4)
    ).toStrictEqual([]);
  });

  it("screenshotChunks keeps whole device pixels at dpr 2", () => {
    const chunks = screenshotChunks(23_456, 2);
    expect(wholePixelChunkProblems(chunks, 2, 8192, 23_456, 4)).toStrictEqual(
      []
    );
  });

  it("screenshotChunks uses 4px steps at dpr 1.25", () => {
    const [first] = screenshotChunks(10_000, 1.25);
    if (first === undefined) {
      throw new Error("expected a first chunk");
    }
    expect(first.height % 4).toBe(0);
    expect(first.height).toBe(6552);
  });

  it("screenshotChunks caps the total at the canvas limits", () => {
    const chunks = screenshotChunks(100_000, 1, 8192, 800);
    const last = chunks.at(-1);
    if (last === undefined) {
      throw new Error("expected a last chunk");
    }
    expect(last.y + last.height).toBeLessThanOrEqual(32_767);
    expect(last.y + last.height).toBeGreaterThan(32_000);
  });

  it("screenshotChunks caps the total by canvas area on wide pages", () => {
    const chunks = screenshotChunks(30_000, 1, 8192, 16_384);
    const last = chunks.at(-1);
    if (last === undefined) {
      throw new Error("expected a last chunk");
    }
    expect(last.y + last.height).toBe(16_384);
  });

  it("screenshotChunks returns nothing for an empty page", () => {
    expect(screenshotChunks(0, 1)).toStrictEqual([]);
  });

  it("viewportSizedIndices finds elements that grew with the viewport", () => {
    expect(
      viewportSizedIndices([800, 64, 400], [900, 64, 450], 100)
    ).toStrictEqual([0, 2]);
  });

  it("viewportSizedIndices ignores reflow larger than the viewport change", () => {
    expect(viewportSizedIndices([300], [700], 100)).toStrictEqual([]);
  });

  it("viewportSizedIndices ignores unmeasurable entries", () => {
    expect(viewportSizedIndices([null, 800], [900, 900], 100)).toStrictEqual([
      1,
    ]);
  });

  it("wholePixelUnit returns the smallest whole-device-pixel step", () => {
    const cases = [
      { dpr: 1, unit: 1 },
      { dpr: 1.25, unit: 4 },
      { dpr: 1.5, unit: 2 },
      { dpr: 1.75, unit: 4 },
      { dpr: 2, unit: 1 },
      { dpr: 2.5, unit: 2 },
      { dpr: 3, unit: 1 },
      { dpr: 0.5, unit: 2 },
    ];
    expect(cases.map(({ dpr }) => wholePixelUnit(dpr))).toStrictEqual(
      cases.map(({ unit }) => unit)
    );
  });

  it("wholePixelUnit falls back to one for a non-positive or non-finite dpr", () => {
    const dprs = [
      0,
      -0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];
    expect(dprs.map((dpr) => wholePixelUnit(dpr))).toStrictEqual([
      1, 1, 1, 1, 1, 1,
    ]);
  });

  it("wholePixelUnit keeps every supported dpr on the device-pixel grid", () => {
    const problems = SCREENSHOT_DPRS.filter((dpr) => {
      const unit = wholePixelUnit(dpr);
      const device = dpr * unit;
      if (Math.abs(device - Math.round(device)) >= 1e-6) {
        return true;
      }
      for (let smaller = 1; smaller < unit; smaller += 1) {
        const smallerDevice = dpr * smaller;
        if (Math.abs(smallerDevice - Math.round(smallerDevice)) < 1e-6) {
          return true;
        }
      }
      return false;
    });
    expect(problems).toStrictEqual([]);
  });

  it("[I3] treatmentFor follows the documented release, hide, and pin order", () => {
    const viewportWidth = 1280;
    const viewportHeight = 800;
    const decisions = [
      treatmentFor(
        "sticky",
        { x: 0, y: 0, width: 1280, height: 64 },
        viewportWidth,
        viewportHeight,
        { seenScrolled: true }
      ),
      treatmentFor(
        "fixed",
        { x: 0, y: 0, width: 1280, height: 64 },
        viewportWidth,
        viewportHeight,
        { seenScrolled: true }
      ),
      treatmentFor(
        "fixed",
        { x: 0, y: 0, width: 1088, height: 680 },
        viewportWidth,
        viewportHeight
      ),
      treatmentFor(
        "fixed",
        { x: 0, y: 0, width: 1087, height: 680 },
        viewportWidth,
        viewportHeight
      ),
      treatmentFor(
        "fixed",
        { x: 0, y: 752, width: 64, height: 48 },
        viewportWidth,
        viewportHeight
      ),
      treatmentFor(
        "fixed",
        { x: 0, y: 700, width: 64, height: 40 },
        viewportWidth,
        viewportHeight
      ),
      treatmentFor(
        "fixed",
        { x: 0, y: 0, width: 1280, height: 64 },
        viewportWidth,
        viewportHeight
      ),
    ];
    expect(decisions).toStrictEqual([
      "release",
      "hide",
      "hide",
      "pin",
      "hide",
      "pin",
      "pin",
    ]);
  });

  it("[I6] screenshotChunks keeps chunks on the device-pixel grid within the limit", () => {
    const problems: string[] = [];
    for (const dpr of [1, 1.25, 1.5, 1.75, 2, 3]) {
      for (const contentHeight of [1, 8193, 23_456, 80_000]) {
        problems.push(
          ...wholePixelChunkProblems(
            screenshotChunks(contentHeight, dpr),
            dpr,
            8192,
            contentHeight,
            WHOLE_PIXEL_STEP_LIMIT
          )
        );
      }
    }
    expect(problems).toStrictEqual([]);
  });

  it("[I10] resizeRect keeps the anchored edge fixed across all eight handles", () => {
    const handles: readonly ResizeHandle[] = [
      "n",
      "ne",
      "e",
      "se",
      "s",
      "sw",
      "w",
      "nw",
    ];
    const start = { x: 100, y: 100, width: 200, height: 100 };
    const tolerance = 1e-9;
    const problems: string[] = [];
    for (const handle of handles) {
      const resized = resizeRect(start, handle, 10, 10, {
        bounds: { width: 1000, height: 800 },
      });
      if (resized.width <= 0 || resized.height <= 0) {
        problems.push(`${handle} collapsed the rect`);
      }
      if (
        handle.includes("w") &&
        Math.abs(resized.x + resized.width - (start.x + start.width)) >
          tolerance
      ) {
        problems.push(`${handle} did not keep the right edge`);
      }
      if (handle.includes("e") && Math.abs(resized.x - start.x) > tolerance) {
        problems.push(`${handle} did not keep the left edge`);
      }
      if (
        !handle.includes("w") &&
        !handle.includes("e") &&
        Math.abs(resized.x + resized.width / 2 - (start.x + start.width / 2)) >
          tolerance
      ) {
        problems.push(`${handle} did not keep the horizontal center`);
      }
      if (
        handle.includes("n") &&
        Math.abs(resized.y + resized.height - (start.y + start.height)) >
          tolerance
      ) {
        problems.push(`${handle} did not keep the bottom edge`);
      }
      if (handle.includes("s") && Math.abs(resized.y - start.y) > tolerance) {
        problems.push(`${handle} did not keep the top edge`);
      }
      if (
        !handle.includes("n") &&
        !handle.includes("s") &&
        Math.abs(
          resized.y + resized.height / 2 - (start.y + start.height / 2)
        ) > tolerance
      ) {
        problems.push(`${handle} did not keep the vertical center`);
      }
    }
    expect(problems).toStrictEqual([]);
  });

  it("[I12] stitchCanvasFor never exceeds the canvas limits", () => {
    const problems: string[] = [];
    for (const width of [1, 800, 16_384, 40_000]) {
      const limit = Math.min(
        MAX_CANVAS_DIM,
        Math.floor(MAX_CANVAS_AREA / width)
      );
      for (const dpr of [1, 1.5, 2]) {
        let previous = 0;
        for (const measuredHeight of [0, 1, 1000, 4000, 30_000, 100_000]) {
          const canvasHeight = stitchCanvasFor(measuredHeight, 800, dpr, width);
          if (canvasHeight > limit) {
            problems.push(
              `height ${canvasHeight} exceeds ${limit} at width ${width}`
            );
          }
          if (canvasHeight < previous) {
            problems.push(
              `height ${canvasHeight} shrank from ${previous} at width ${width}`
            );
          }
          previous = canvasHeight;
        }
      }
      const fixedHeight = stitchCanvasFor(4000, 800, 2, width, {
        fixedHeight: true,
      });
      if (fixedHeight !== Math.min(8000, limit)) {
        problems.push(
          `fixed height ${fixedHeight} is not ${Math.min(8000, limit)} at width ${width}`
        );
      }
    }
    expect(problems).toStrictEqual([]);
  });

  it("[I16] keeps all 64 legacy geometry test titles verbatim", () => {
    const titles = readLegacyTitles();
    const source = readFileSync(TEST_SOURCE_URL, "utf-8");
    const missing = titles.filter((title) => !source.includes(`it("${title}"`));
    expect(titles).toHaveLength(64);
    expect(new Set(titles).size).toBe(64);
    expect(missing).toStrictEqual([]);
  });
});
