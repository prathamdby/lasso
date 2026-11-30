import { describe, expect, it } from "vitest";

import {
  HUD_HIDDEN_THRESHOLD,
  MAX_OUTPUT_DEVICE_ROWS,
  MAX_STITCH_GRABS,
  nextGrab,
  planRectChunks,
  recordGrab,
  startStitch,
} from "../../src/core/coverage";
import type {
  CoverageDone,
  CssCrop,
  GrabObservation,
  GrabRequest,
  RowSpan,
  StitchState,
} from "../../src/core/coverage";
import { sliceGeometry, wholePixelUnit } from "../../src/core/geometry";

const DP_RATIOS = [1, 1.25, 1.5, 1.75, 2] as const;
const DEFAULT_BAND_CSS = 52;

interface Growth {
  readonly afterGrab: number;
  readonly heightCss: number;
}

interface Snap {
  readonly grab: number;
  readonly deltaCss: number;
}

interface Scenario {
  readonly dpr: number;
  readonly heightCss: number;
  readonly viewportCss: number;
  readonly hudBandCss: number;
  readonly crop?: CssCrop;
  readonly maxDeviceRows?: number;
  readonly maxScrollCss?: number;
  readonly growth?: readonly Growth[];
  readonly snaps?: readonly Snap[];
  readonly compositorFullAtGrab?: number;
}

interface GrabRecord {
  readonly request: GrabRequest;
  readonly actualScrollCss: number;
  readonly topDeviceRow: number;
  readonly hidden: boolean;
}

interface WriteRecord {
  readonly span: RowSpan;
  readonly grab: GrabRecord;
}

interface SimulationResult {
  readonly done: CoverageDone;
  readonly state: StitchState;
  readonly grabs: readonly GrabRecord[];
  readonly writes: readonly WriteRecord[];
  readonly hudBandDeviceRows: number;
}

const requireValue = <T>(value: T | undefined, label: string): T => {
  if (value === undefined) {
    throw new Error(`expected ${label}`);
  }
  return value;
};

const firstOf = <T>(items: readonly T[]): T =>
  requireValue(items[0], "a first item");
const lastOf = <T>(items: readonly T[]): T =>
  requireValue(items.at(-1), "a last item");

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(value, max));

const heightAtGrab = (scenario: Scenario, grabIndex: number): number => {
  let height = scenario.heightCss;
  for (const growth of scenario.growth ?? []) {
    if (growth.afterGrab < grabIndex) {
      height = Math.max(height, growth.heightCss);
    }
  }
  return height;
};

const snapDeltaAt = (scenario: Scenario, grabIndex: number): number => {
  for (const snap of scenario.snaps ?? []) {
    if (snap.grab === grabIndex) {
      return snap.deltaCss;
    }
  }
  return 0;
};

const runScenario = (scenario: Scenario): SimulationResult => {
  const { dpr, viewportCss } = scenario;
  const hudBandDeviceRows = Math.ceil(scenario.hudBandCss * dpr);
  const frameHeightDeviceRows = Math.round(viewportCss * dpr);
  const initialHeight = heightAtGrab(scenario, 0);

  let state = startStitch({
    dpr,
    viewportHeightCss: viewportCss,
    pageHeightCss: initialHeight,
    hudBandDeviceRows,
    ...(scenario.crop === undefined ? {} : { cropCss: scenario.crop }),
    ...(scenario.maxDeviceRows === undefined
      ? {}
      : { maxDeviceRows: scenario.maxDeviceRows }),
  });

  const grabs: GrabRecord[] = [];
  const writes: WriteRecord[] = [];
  let iterations = 0;

  while (iterations < MAX_STITCH_GRABS + 10) {
    iterations += 1;
    const step = nextGrab(state);
    if (step.kind === "done") {
      return {
        done: step,
        state,
        grabs,
        writes,
        hudBandDeviceRows,
      };
    }

    const grabIndex = step.index;
    const pageHeightCss = heightAtGrab(scenario, grabIndex);
    const maxScrollCss = Math.max(0, pageHeightCss - viewportCss);
    const scrollLimit =
      scenario.maxScrollCss === undefined
        ? maxScrollCss
        : Math.min(scenario.maxScrollCss, maxScrollCss);
    const requested = step.targetCss + snapDeltaAt(scenario, grabIndex);
    const actualScrollCss = clamp(requested, 0, scrollLimit);
    const topDeviceRow = sliceGeometry(
      actualScrollCss,
      viewportCss,
      pageHeightCss,
      dpr
    ).destY;
    const observation: GrabObservation = {
      scrollYCss: actualScrollCss,
      pageHeightCss,
      frameHeightDeviceRows,
      hudBandDeviceRows,
      ...(scenario.compositorFullAtGrab === grabIndex
        ? { compositorFull: true }
        : {}),
    };
    const grab: GrabRecord = {
      request: step,
      actualScrollCss,
      topDeviceRow,
      hidden: step.hidden,
    };
    const result = recordGrab(state, observation);

    grabs.push(grab);
    if (result.write !== undefined) {
      writes.push({ span: result.write, grab });
    }
    const { state: nextState } = result;
    state = nextState;
  }

  throw new Error("coverage did not terminate within the grab budget");
};

const recordState = (
  state: StitchState,
  observation: GrabObservation
): StitchState => recordGrab(state, observation).state;

const startDeviceRow = (scenario: Scenario): number =>
  scenario.crop === undefined
    ? 0
    : Math.round(scenario.crop.top * scenario.dpr);

const expectContiguousWrites = (
  result: SimulationResult,
  expectedStart: number,
  expectedEnd?: number
): number => {
  let cursor = expectedStart;
  for (const { span } of result.writes) {
    expect(span.destStart).toBe(cursor);
    expect(span.destEnd).toBeGreaterThan(span.destStart);
    expect(span.srcEnd - span.srcStart).toBe(span.destEnd - span.destStart);
    expect(span.srcStart).toBeGreaterThanOrEqual(0);
    cursor = span.destEnd;
  }
  expect(result.done.coveredDeviceRows).toBe(cursor - expectedStart);
  if (expectedEnd !== undefined) {
    expect(cursor).toBe(expectedEnd);
  }
  return cursor;
};

const expectNoHudBandRowsFromVisibleGrabs = (
  result: SimulationResult
): void => {
  const frameHeight = result.state.frameHeightDeviceRows;

  for (const { span, grab } of result.writes) {
    if (grab.hidden) {
      continue;
    }
    const bandEnd = grab.topDeviceRow + frameHeight;
    const bandStart = bandEnd - result.hudBandDeviceRows;
    const overlaps = span.destStart < bandEnd && span.destEnd > bandStart;
    expect(overlaps).toBeFalsy();
  }
};

const regularGrabCount = (scenario: Scenario): number => {
  const { dpr, heightCss, viewportCss } = scenario;
  const frameHeight = Math.round(viewportCss * dpr);
  const pageBottom = Math.round(heightCss * dpr);
  const band = Math.ceil(scenario.hudBandCss * dpr);
  const unit = wholePixelUnit(dpr);
  const maxScroll = Math.max(0, heightCss - viewportCss);

  let written = frameHeight;
  let count = 1;

  while (written < pageBottom) {
    const target = Math.min(Math.floor(written / dpr / unit) * unit, maxScroll);
    const frameTop = Math.round(target * dpr);
    const finalHidden =
      frameTop + frameHeight - band < pageBottom &&
      pageBottom <= frameTop + frameHeight;
    if (finalHidden) {
      return count + 1;
    }
    const cleanEnd = Math.min(pageBottom, frameTop + frameHeight - band);
    if (cleanEnd <= written) {
      return count;
    }
    written = cleanEnd;
    count += 1;
  }

  return count;
};

describe.each(DP_RATIOS)("core/coverage stitch at DPR %s", (dpr) => {
  const byDpr = (deviceRows: number): number => deviceRows * dpr;

  it("[I18] captures a single viewport with one hidden grab", () => {
    const scenario: Scenario = {
      dpr,
      heightCss: 600,
      viewportCss: 800,
      hudBandCss: DEFAULT_BAND_CSS,
    };
    const result = runScenario(scenario);
    const expectedEnd = Math.round(byDpr(600));

    expect([
      result.done.status,
      result.done.grabs,
      result.grabs.length,
      firstOf(result.grabs).hidden,
      firstOf(result.grabs).request.targetCss,
      firstOf(result.writes).span.destEnd,
    ]).toStrictEqual(["complete", 1, 1, true, 0, expectedEnd]);
    expectContiguousWrites(result, 0, expectedEnd);
    expect(result.done.coveredCssHeight).toBeCloseTo(600, 6);
  });

  it("[I18] captures a viewport plus one row with a clamped hidden grab", () => {
    const scenario: Scenario = {
      dpr,
      heightCss: 801,
      viewportCss: 800,
      hudBandCss: DEFAULT_BAND_CSS,
    };
    const result = runScenario(scenario);
    const expectedEnd = Math.round(byDpr(801));

    expect([
      result.done.status,
      result.grabs.length,
      result.grabs.every((grab) => grab.hidden),
      firstOf(result.grabs).request.targetCss,
      lastOf(result.grabs).request.targetCss,
    ]).toStrictEqual(["complete", 2, true, 0, 1]);
    expectContiguousWrites(result, 0, expectedEnd);
  });

  it("[I18] hides both grabs when the second reaches exactly the page end", () => {
    const scenario: Scenario = {
      dpr,
      heightCss: 1600,
      viewportCss: 800,
      hudBandCss: DEFAULT_BAND_CSS,
    };
    const result = runScenario(scenario);
    const frameHeight = Math.round(byDpr(800));
    const expectedEnd = Math.round(byDpr(1600));

    expect([
      result.done.status,
      result.grabs.length,
      result.grabs.every((grab) => grab.hidden),
      lastOf(result.grabs).request.targetCss,
      firstOf(result.writes).span.destEnd,
    ]).toStrictEqual(["complete", 2, true, 800, frameHeight]);
    expectContiguousWrites(result, 0, expectedEnd);
    expectNoHudBandRowsFromVisibleGrabs(result);
  });

  it("[I17][I18] captures 10,000 px once with no HUD rows and the closed-form grab count", () => {
    const scenario: Scenario = {
      dpr,
      heightCss: 10_000,
      viewportCss: 800,
      hudBandCss: DEFAULT_BAND_CSS,
    };
    const result = runScenario(scenario);
    const expectedEnd = Math.round(byDpr(10_000));
    const expectedGrabs = regularGrabCount(scenario);

    expect([
      result.done.status,
      result.done.grabs,
      result.grabs.length,
      result.grabs.some((grab) => !grab.hidden),
    ]).toStrictEqual(["complete", expectedGrabs, expectedGrabs, true]);
    expectContiguousWrites(result, 0, expectedEnd);
    expect(lastOf(result.writes).span.destEnd).toBe(expectedEnd);
    expectNoHudBandRowsFromVisibleGrabs(result);
  });

  it("[I18] repairs a scroll-snap gap at the previous offset and finishes hidden", () => {
    const scenario: Scenario = {
      dpr,
      heightCss: 5000,
      viewportCss: 800,
      hudBandCss: DEFAULT_BAND_CSS,
      snaps: [{ grab: 2, deltaCss: 152 }],
    };
    const result = runScenario(scenario);
    const expectedEnd = Math.round(byDpr(5000));

    expect(result.done.status).toBe("complete");
    expectContiguousWrites(result, 0, expectedEnd);

    const repairIndex = result.grabs.findIndex((grab) => grab.request.repair);
    expect(repairIndex).toBeGreaterThanOrEqual(0);
    const repair = requireValue(result.grabs[repairIndex], "the repair grab");
    expect([
      repair.hidden,
      repair.request.targetCss,
      result.grabs.slice(repairIndex).every((grab) => grab.hidden),
    ]).toStrictEqual([true, 800, true]);
    expectNoHudBandRowsFromVisibleGrabs(result);
  });

  it("[I15][I18] retries a stall hidden once, then reports truncation", () => {
    const scenario: Scenario = {
      dpr,
      heightCss: 5000,
      viewportCss: 800,
      hudBandCss: DEFAULT_BAND_CSS,
      maxScrollCss: 3000,
    };
    const result = runScenario(scenario);
    const expectedEnd = Math.round(byDpr(5000));
    const covered = result.done.coveredDeviceRows;

    expect([
      result.done.status,
      result.done.reason,
      covered > 0,
      covered < expectedEnd,
      result.grabs.some((grab) => !grab.hidden),
      lastOf(result.grabs).hidden,
    ]).toStrictEqual(["truncated", "stall", true, true, true, true]);
    expectContiguousWrites(result, 0, covered);
    expectNoHudBandRowsFromVisibleGrabs(result);
  });

  it("[I12][I18] grows the coverage bound from 5,000 to 9,000 px", () => {
    const scenario: Scenario = {
      dpr,
      heightCss: 5000,
      viewportCss: 800,
      hudBandCss: DEFAULT_BAND_CSS,
      growth: [{ afterGrab: 0, heightCss: 9000 }],
    };
    const result = runScenario(scenario);
    const expectedEnd = Math.round(byDpr(9000));

    expect([
      result.done.status,
      result.done.coveredDeviceRows,
      result.grabs.some((grab) => grab.request.targetCss > 5000),
    ]).toStrictEqual(["complete", expectedEnd, true]);
    expectContiguousWrites(result, 0, expectedEnd);
    expect(lastOf(result.writes).span.destEnd).toBe(expectedEnd);
  });

  it("[I18] captures only the rows of a resized crop", () => {
    const scenario: Scenario = {
      dpr,
      heightCss: 5000,
      viewportCss: 800,
      hudBandCss: DEFAULT_BAND_CSS,
      crop: { top: 1000, height: 2000 },
    };
    const result = runScenario(scenario);
    const start = startDeviceRow(scenario);
    const expectedEnd = Math.round(byDpr(3000));

    expect([
      result.done.status,
      result.done.coveredDeviceRows,
      result.done.cropCss?.height,
      firstOf(result.grabs).request.targetCss,
      result.writes.every(
        ({ span }) => span.destStart >= start && span.destEnd <= expectedEnd
      ),
    ]).toStrictEqual(["complete", expectedEnd - start, 2000, 1000, true]);
    expectContiguousWrites(result, start, expectedEnd);
    expectNoHudBandRowsFromVisibleGrabs(result);
  });

  it("[I12][I15] stops at the 500-grab cap", () => {
    const scenario: Scenario = {
      dpr,
      heightCss: 100_000,
      viewportCss: 100,
      hudBandCss: 10,
    };
    const result = runScenario(scenario);

    expect([
      result.done.status,
      result.done.reason,
      result.done.grabs,
      result.grabs.length,
      result.done.coveredDeviceRows < Math.round(byDpr(100_000)),
    ]).toStrictEqual([
      "truncated",
      "grab-cap",
      MAX_STITCH_GRABS,
      MAX_STITCH_GRABS,
      true,
    ]);
    expectContiguousWrites(result, 0, result.done.coveredDeviceRows);
  });

  it("[I15] stops at the output device-row cap", () => {
    const scenario: Scenario = {
      dpr,
      heightCss: 10_000,
      viewportCss: 800,
      hudBandCss: DEFAULT_BAND_CSS,
      maxDeviceRows: 3000,
    };
    const result = runScenario(scenario);

    expect([
      result.done.status,
      result.done.reason,
      result.done.coveredDeviceRows,
    ]).toStrictEqual(["truncated", "row-cap", 3000]);
    expectContiguousWrites(result, 0, 3000);
  });

  it("[I15] stops when the compositor reports full()", () => {
    const scenario: Scenario = {
      dpr,
      heightCss: 5000,
      viewportCss: 800,
      hudBandCss: DEFAULT_BAND_CSS,
      compositorFullAtGrab: 3,
    };
    const result = runScenario(scenario);

    expect([
      result.done.status,
      result.done.reason,
      result.done.grabs,
      result.writes.length,
      result.done.coveredDeviceRows < Math.round(byDpr(5000)),
    ]).toStrictEqual(["truncated", "compressed-cap", 4, 3, true]);
    expectContiguousWrites(result, 0, result.done.coveredDeviceRows);
  });

  it("[I17] starts hidden and stays hidden for a tiny viewport", () => {
    const scenario: Scenario = {
      dpr,
      heightCss: 1600,
      viewportCss: 200,
      hudBandCss: 60,
    };
    const result = runScenario(scenario);
    const band = Math.ceil(60 * dpr);
    const expectedEnd = Math.round(byDpr(1600));

    expect([
      band >= HUD_HIDDEN_THRESHOLD * Math.round(200 * dpr),
      result.done.status,
      result.grabs.every((grab) => grab.hidden),
    ]).toStrictEqual([true, "complete", true]);
    expectContiguousWrites(result, 0, expectedEnd);
  });
});

describe("core/coverage anomaly edge cases", () => {
  it("clamps a resized crop to the covered page end", () => {
    const result = runScenario({
      dpr: 1,
      heightCss: 2500,
      viewportCss: 800,
      hudBandCss: DEFAULT_BAND_CSS,
      crop: { top: 1000, height: 2000 },
    });

    expect(result.done.status).toBe("complete");
    expect(result.done.coveredDeviceRows).toBe(1500);
    expect(result.done.cropCss).toStrictEqual({ top: 1000, height: 1500 });
    expectContiguousWrites(result, 1000, 2500);
  });

  it("fails with nothing-captured when the crop starts below the page", () => {
    const state = startStitch({
      dpr: 1,
      viewportHeightCss: 800,
      pageHeightCss: 1000,
      hudBandDeviceRows: 52,
      cropCss: { top: 2000, height: 500 },
    });
    const step = nextGrab(state);

    expect(step.kind).toBe("done");
    if (step.kind !== "done") {
      throw new Error("expected the run to end before any grab");
    }
    expect(step.status).toBe("failed");
    expect(step.failure).toStrictEqual({ kind: "nothing-captured" });
    expect(step.grabs).toBe(0);
  });

  it("fails with zoom-changed when the decoded frame height drifts", () => {
    const state = startStitch({
      dpr: 1,
      viewportHeightCss: 800,
      pageHeightCss: 2400,
      hudBandDeviceRows: 52,
    });
    const result = recordGrab(state, {
      scrollYCss: 0,
      pageHeightCss: 2400,
      frameHeightDeviceRows: 802,
      hudBandDeviceRows: 52,
    });
    const step = nextGrab(result.state);

    expect(step.kind).toBe("done");
    if (step.kind !== "done") {
      throw new Error("expected the run to fail");
    }
    expect(step.status).toBe("failed");
    expect(step.failure).toStrictEqual({
      kind: "zoom-changed",
      expectedDeviceRows: 800,
      actualDeviceRows: 802,
    });
  });

  it("tolerates one device row of frame-height rounding", () => {
    const state = startStitch({
      dpr: 1.25,
      viewportHeightCss: 801,
      pageHeightCss: 801,
      hudBandDeviceRows: 65,
    });
    const result = recordGrab(state, {
      scrollYCss: 0,
      pageHeightCss: 801,
      frameHeightDeviceRows: 1002,
      hudBandDeviceRows: 65,
    });

    expect(result.write).toBeDefined();
    expect(result.state.stop).toBeNull();
  });

  it("fails with nothing-captured on an empty page", () => {
    const state = startStitch({
      dpr: 1,
      viewportHeightCss: 800,
      pageHeightCss: 0,
      hudBandDeviceRows: 0,
    });
    const step = nextGrab(state);

    expect(step.kind).toBe("done");
    if (step.kind !== "done") {
      throw new Error("expected the run to stop immediately");
    }
    expect(step.status).toBe("failed");
    expect(step.failure).toStrictEqual({ kind: "nothing-captured" });
  });

  it("reports a gap that no previous frame can repair", () => {
    let state = startStitch({
      dpr: 1,
      viewportHeightCss: 800,
      pageHeightCss: 5000,
      hudBandDeviceRows: 52,
    });
    const first = nextGrab(state);
    if (first.kind !== "grab") {
      throw new Error("expected a first grab");
    }
    state = recordState(state, {
      scrollYCss: 0,
      pageHeightCss: 5000,
      frameHeightDeviceRows: 800,
      hudBandDeviceRows: 52,
    });
    const second = nextGrab(state);
    if (second.kind !== "grab") {
      throw new Error("expected a second grab");
    }
    // Snap far enough that the previous frame cannot reach the missing rows.
    state = recordState(state, {
      scrollYCss: 2000,
      pageHeightCss: 5000,
      frameHeightDeviceRows: 800,
      hudBandDeviceRows: 52,
    });
    const step = nextGrab(state);

    expect(step.kind).toBe("done");
    if (step.kind !== "done") {
      throw new Error("expected the gap to stop the run");
    }
    expect(step.status).toBe("truncated");
    expect(step.reason).toBe("gap");
    expect(step.coveredDeviceRows).toBe(800);
  });
});

const createRandom = (seed: number) => {
  let value = seed % 4_294_967_296;
  return (): number => {
    value = (value * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return value / 4_294_967_296;
  };
};

const pick = <T>(random: () => number, items: readonly T[]): T =>
  requireValue(items[Math.floor(random() * items.length)], "a random pick");

const chunkEnd = (chunks: readonly { y: number; height: number }[]): number => {
  const last = lastOf(chunks);
  return last.y + last.height;
};

const randomScenario = (random: () => number): Scenario => {
  const dpr = pick(random, DP_RATIOS);
  const viewportCss = Math.round(200 + random() * 800);
  const heightCss = Math.round(viewportCss + random() * viewportCss * 8);
  const hudBandCss =
    random() < 0.15 ? random() * viewportCss * 0.5 : random() * 60;

  let crop: CssCrop | undefined;
  if (random() < 0.25 && heightCss > 200) {
    const top = Math.round(random() * (heightCss - 1));
    const available = heightCss - top;
    crop = {
      top,
      height: Math.max(1, Math.round(random() * available)),
    };
  }

  const maxDeviceRows =
    random() < 0.15
      ? Math.max(1, Math.round(200 + random() * 5000))
      : MAX_OUTPUT_DEVICE_ROWS;
  const maxScrollCss =
    random() < 0.15 ? Math.round(random() * heightCss) : undefined;
  const growth =
    random() < 0.3
      ? [
          {
            afterGrab: 0,
            heightCss: Math.round(heightCss + random() * viewportCss * 4),
          },
        ]
      : undefined;
  const snaps: Snap[] = [];
  if (random() < 0.4) {
    const count = 1 + Math.floor(random() * 2);
    for (let index = 0; index < count; index += 1) {
      snaps.push({
        grab: 1 + Math.floor(random() * 4),
        deltaCss: Math.round((random() - 0.5) * viewportCss * 0.8),
      });
    }
  }

  return {
    dpr,
    heightCss,
    viewportCss,
    hudBandCss,
    ...(crop === undefined ? {} : { crop }),
    maxDeviceRows,
    ...(maxScrollCss === undefined ? {} : { maxScrollCss }),
    ...(growth === undefined ? {} : { growth }),
    ...(snaps.length === 0 ? {} : { snaps }),
  };
};

describe("[I17][I18] core/coverage seeded property test", () => {
  it("writes every covered row once and never writes HUD rows from visible grabs", () => {
    const violations: string[] = [];

    for (let seed = 0; seed < 200; seed += 1) {
      const random = createRandom(seed + 1);
      const scenario = randomScenario(random);
      const { crop, dpr, maxDeviceRows } = scenario;
      const result = runScenario(scenario);
      const start = startDeviceRow(scenario);
      const observedHeight = heightAtGrab(
        scenario,
        Math.max(0, result.done.grabs - 1)
      );
      const documentTarget = Math.min(
        Math.round(observedHeight * dpr),
        crop === undefined
          ? Number.POSITIVE_INFINITY
          : Math.round((crop.top + crop.height) * dpr)
      );
      const expectedTarget = Math.min(
        documentTarget,
        maxDeviceRows ?? MAX_OUTPUT_DEVICE_ROWS
      );
      const lastEnd =
        result.writes.length === 0 ? start : lastOf(result.writes).span.destEnd;

      if (result.done.grabs > MAX_STITCH_GRABS) {
        violations.push(`seed ${seed}: grab budget exceeded`);
      }
      if (result.done.grabs !== result.grabs.length) {
        violations.push(`seed ${seed}: unrecorded grab requests`);
      }
      if (result.done.status === "complete" && lastEnd !== expectedTarget) {
        violations.push(
          `seed ${seed}: completed at ${lastEnd}, expected ${expectedTarget}`
        );
      }
      if (
        result.done.status === "truncated" &&
        !(
          result.done.coveredDeviceRows < documentTarget &&
          result.done.reason !== null
        )
      ) {
        violations.push(`seed ${seed}: truncated without a shortfall`);
      }
      if (
        result.done.status === "failed" &&
        !(result.done.failure !== null && result.done.coveredDeviceRows === 0)
      ) {
        violations.push(`seed ${seed}: failed without a clean failure`);
      }

      expectContiguousWrites(result, start);
      expectNoHudBandRowsFromVisibleGrabs(result);
    }

    expect(violations).toStrictEqual([]);
  });
});

describe("core/coverage planRectChunks", () => {
  it.each([
    { dpr: 1, deviceRows: 40_000 },
    { dpr: 2, deviceRows: 80_000 },
    { dpr: 3, deviceRows: 120_000 },
  ])(
    "[I18] covers 40,000 CSS px at DPR $dpr without the legacy 32,767 cap",
    ({ dpr, deviceRows }) => {
      const plan = planRectChunks({
        pageHeightCss: 40_000,
        dpr,
        maxChunkDevicePx: 8192,
        maxDeviceRows: MAX_OUTPUT_DEVICE_ROWS,
      });

      const end = chunkEnd(plan.chunks);

      expect([
        plan.truncated,
        plan.coveredCssHeight,
        end,
        end * dpr,
        end > 32_767,
        firstOf(plan.chunks).y,
      ]).toStrictEqual([false, 40_000, 40_000, deviceRows, true, 0]);
    }
  );

  it("keeps every chunk on a whole-pixel grid and under maxChunkDevicePx", () => {
    const dpr = 1.75;
    const plan = planRectChunks({
      pageHeightCss: 40_000,
      dpr,
      maxChunkDevicePx: 8192,
      maxDeviceRows: MAX_OUTPUT_DEVICE_ROWS,
    });
    const unit = wholePixelUnit(dpr);

    expect(plan.chunks.length).toBeGreaterThan(1);
    for (const chunk of plan.chunks) {
      expect(chunk.y % unit).toBe(0);
      expect(chunk.height % unit).toBe(0);
      expect(Math.round(chunk.height * dpr)).toBeLessThanOrEqual(8192);
    }
  });

  it("[I15] truncates at the output device-row cap", () => {
    const plan = planRectChunks({
      pageHeightCss: 100_000,
      dpr: 1,
      maxChunkDevicePx: 8192,
      maxDeviceRows: 30_000,
    });

    expect(plan.truncated).toBeTruthy();
    expect(plan.coveredCssHeight).toBe(30_000);
    expect(chunkEnd(plan.chunks)).toBe(30_000);
  });

  it("applies the row cap on the whole-pixel grid", () => {
    const dpr = 1.25;
    const plan = planRectChunks({
      pageHeightCss: 100_000,
      dpr,
      maxChunkDevicePx: 8192,
      maxDeviceRows: 1000,
    });

    expect(plan.truncated).toBeTruthy();
    expect(plan.coveredCssHeight).toBe(800);
    expect(chunkEnd(plan.chunks)).toBe(800);
    expect(chunkEnd(plan.chunks) * dpr).toBe(1000);
  });

  it("stops chunks at the crop bottom", () => {
    const plan = planRectChunks({
      pageHeightCss: 10_000,
      dpr: 1,
      maxChunkDevicePx: 8192,
      maxDeviceRows: MAX_OUTPUT_DEVICE_ROWS,
      cropCss: { top: 2000, height: 3000 },
    });

    expect(plan.truncated).toBeFalsy();
    expect(plan.coveredCssHeight).toBe(5000);
    expect(chunkEnd(plan.chunks)).toBe(5000);
  });

  it("drops chunks that end above the crop top", () => {
    const plan = planRectChunks({
      pageHeightCss: 40_000,
      dpr: 1,
      maxChunkDevicePx: 8192,
      maxDeviceRows: MAX_OUTPUT_DEVICE_ROWS,
      cropCss: { top: 30_000, height: 5000 },
    });

    expect(plan.coveredCssHeight).toBe(35_000);
    expect(plan.truncated).toBeFalsy();
    expect(firstOf(plan.chunks).y).toBe(24_576);
    expect(chunkEnd(plan.chunks)).toBe(35_000);
  });

  it("[I15] reports a crop cut short by the row cap", () => {
    const plan = planRectChunks({
      pageHeightCss: 40_000,
      dpr: 1,
      maxChunkDevicePx: 8192,
      maxDeviceRows: 32_000,
      cropCss: { top: 30_000, height: 5000 },
    });

    expect(plan.truncated).toBeTruthy();
    expect(plan.coveredCssHeight).toBe(32_000);
    expect(chunkEnd(plan.chunks)).toBe(32_000);
  });
});
