import {
  cropRectForStitch,
  screenshotChunks,
  sliceGeometry,
  wholePixelUnit,
} from "./geometry";
import type { ChunkSpec } from "./geometry";

/*
 * Source coverage: which document device rows a grab contributes, where the
 * next grab scrolls, when the HUD band must be masked or the shutter hidden,
 * how anomalies are detected and repaired, and when the run stops.
 *
 * The stitch half is a pure state machine. `nextGrab` asks for one grab and
 * `recordGrab` reports what the page actually did; no browser state lives here.
 */

export const MAX_STITCH_GRABS = 500;
export const MAX_OUTPUT_DEVICE_ROWS = 131_072;
export const HUD_HIDDEN_THRESHOLD = 0.25;

export interface CssCrop {
  readonly top: number;
  readonly height: number;
}

export interface StitchInput {
  readonly dpr: number;
  readonly viewportHeightCss: number;
  readonly pageHeightCss: number;
  readonly hudBandDeviceRows?: number;
  readonly cropCss?: CssCrop;
  readonly maxDeviceRows?: number;
}

export interface GrabObservation {
  readonly scrollYCss: number;
  readonly pageHeightCss: number;
  readonly frameHeightDeviceRows: number;
  readonly hudBandDeviceRows: number;
  readonly compositorFull?: boolean;
}

export interface GrabRequest {
  readonly kind: "grab";
  readonly index: number;
  readonly targetCss: number;
  readonly hidden: boolean;
  readonly repair: boolean;
}

export type TruncationReason =
  | "compressed-cap"
  | "gap"
  | "grab-cap"
  | "row-cap"
  | "stall";

export type CoverageFailure =
  | {
      readonly kind: "zoom-changed";
      readonly expectedDeviceRows: number;
      readonly actualDeviceRows: number;
    }
  | { readonly kind: "nothing-captured" };

export type CoverageStatus = "complete" | "failed" | "truncated";

export type StitchStop =
  | { readonly status: "complete" }
  | { readonly status: "truncated"; readonly reason: TruncationReason }
  | { readonly status: "failed"; readonly failure: CoverageFailure };

export interface CoverageDone {
  readonly kind: "done";
  readonly status: CoverageStatus;
  readonly reason: TruncationReason | null;
  readonly failure: CoverageFailure | null;
  readonly grabs: number;
  readonly coveredDeviceRows: number;
  readonly coveredCssHeight: number;
  readonly cropCss: CssCrop | null;
}

export interface RowSpan {
  readonly destStart: number;
  readonly destEnd: number;
  readonly srcStart: number;
  readonly srcEnd: number;
}

export interface StitchState {
  readonly dpr: number;
  readonly viewportHeightCss: number;
  readonly pageHeightCss: number;
  readonly hudBandDeviceRows: number;
  readonly frameHeightDeviceRows: number;
  readonly lastWrittenDeviceRow: number;
  readonly startDeviceRow: number;
  readonly grabs: number;
  readonly hiddenMode: boolean;
  readonly previousSettledCss: number | null;
  readonly pendingRepairCss: number | null;
  readonly cropCss: CssCrop | null;
  readonly maxDeviceRows: number;
  readonly stop: StitchStop | null;
}

export type StitchStep = CoverageDone | GrabRequest;

export interface RectChunkInput {
  readonly pageHeightCss: number;
  readonly dpr: number;
  readonly maxChunkDevicePx: number;
  readonly maxDeviceRows: number;
  readonly cropCss?: CssCrop;
}

export type RectChunk = ChunkSpec;

export interface RectChunkPlan {
  readonly chunks: readonly RectChunk[];
  readonly coveredCssHeight: number;
  readonly truncated: boolean;
}

const FINITE = 0;
const NON_NEGATIVE = 1;
const POSITIVE = 2;
const POSITIVE_INTEGER = 3;

const TRUNCATED = "truncated";
const FAILED = "failed";
const COMPLETE = "complete";
const NOTHING = "nothing-captured";

const assertNumber = (
  value: number,
  label: string,
  mode: number = NON_NEGATIVE
): void => {
  const valid =
    mode === POSITIVE_INTEGER
      ? Number.isInteger(value) && value > 0
      : Number.isFinite(value) &&
        (mode === FINITE || (mode === NON_NEGATIVE ? value >= 0 : value > 0));
  if (!valid) {
    throw new RangeError(`coverage: ${label}`);
  }
};

const stopTruncated = (reason: TruncationReason): StitchStop => ({
  status: TRUNCATED,
  reason,
});
const stopFailed = (failure: CoverageFailure): StitchStop => ({
  status: FAILED,
  failure,
});
const STOP_COMPLETE: StitchStop = { status: COMPLETE };

const cropBottomDeviceRow = (state: StitchState): number =>
  state.cropCss === null
    ? Number.POSITIVE_INFINITY
    : Math.round((state.cropCss.top + state.cropCss.height) * state.dpr);

const endDeviceRow = (state: StitchState): number =>
  Math.min(
    Math.round(state.pageHeightCss * state.dpr),
    cropBottomDeviceRow(state),
    state.maxDeviceRows
  );

const doneFor = (state: StitchState, stop: StitchStop): CoverageDone => {
  const coveredDeviceRows = Math.max(
    0,
    state.lastWrittenDeviceRow - state.startDeviceRow
  );

  let status: CoverageStatus = stop.status;
  let reason = stop.status === TRUNCATED ? stop.reason : null;
  let failure = stop.status === FAILED ? stop.failure : null;
  let cropCss: CssCrop | null = null;

  if (status !== FAILED && state.cropCss !== null) {
    try {
      const clamped = cropRectForStitch(
        {
          x: 0,
          y: state.cropCss.top,
          width: 1,
          height: state.cropCss.height,
        },
        state.lastWrittenDeviceRow / state.dpr
      );
      cropCss = { top: clamped.y, height: clamped.height };
    } catch {
      status = FAILED;
      reason = null;
      failure = { kind: NOTHING };
    }
  }

  if (status === COMPLETE && coveredDeviceRows === 0) {
    status = FAILED;
    reason = null;
    failure = { kind: NOTHING };
  }

  return {
    kind: "done",
    status,
    reason,
    failure,
    grabs: state.grabs,
    coveredDeviceRows,
    coveredCssHeight: coveredDeviceRows / state.dpr,
    cropCss,
  };
};

/**
 * Creates the stitch state. `w` starts at the crop top, or at row 0. A crop
 * that already begins below the page can never be reached, so the run starts
 * failed instead of scrolling to an empty region.
 */
export const startStitch = (input: StitchInput): StitchState => {
  assertNumber(input.dpr, "dpr", POSITIVE);
  assertNumber(input.viewportHeightCss, "viewportHeightCss", POSITIVE);
  assertNumber(input.pageHeightCss, "pageHeightCss");
  if (input.maxDeviceRows !== undefined) {
    assertNumber(input.maxDeviceRows, "maxDeviceRows", POSITIVE_INTEGER);
  }
  if (input.hudBandDeviceRows !== undefined) {
    assertNumber(input.hudBandDeviceRows, "hudBandDeviceRows");
  }

  const crop = input.cropCss ?? null;
  if (crop !== null) {
    assertNumber(crop.top, "cropCss.top");
    assertNumber(crop.height, "cropCss.height", POSITIVE);
  }

  const frameHeightDeviceRows = Math.round(input.viewportHeightCss * input.dpr);
  const startDeviceRow = crop === null ? 0 : Math.round(crop.top * input.dpr);
  const hudBandDeviceRows = input.hudBandDeviceRows ?? 0;
  const hiddenMode =
    hudBandDeviceRows >= HUD_HIDDEN_THRESHOLD * frameHeightDeviceRows;
  const unreachableCrop =
    crop !== null &&
    startDeviceRow >= Math.round(input.pageHeightCss * input.dpr);

  return {
    dpr: input.dpr,
    viewportHeightCss: input.viewportHeightCss,
    pageHeightCss: input.pageHeightCss,
    hudBandDeviceRows,
    frameHeightDeviceRows,
    lastWrittenDeviceRow: startDeviceRow,
    startDeviceRow,
    grabs: 0,
    hiddenMode,
    previousSettledCss: null,
    pendingRepairCss: null,
    cropCss: crop,
    maxDeviceRows: input.maxDeviceRows ?? MAX_OUTPUT_DEVICE_ROWS,
    stop: unreachableCrop ? stopFailed({ kind: NOTHING }) : null,
  };
};

const deriveGrab = (state: StitchState): GrabRequest => {
  const unit = wholePixelUnit(state.dpr);
  const maxScroll = Math.max(0, state.pageHeightCss - state.viewportHeightCss);
  const repair = state.pendingRepairCss;
  const gridTarget =
    Math.floor(state.lastWrittenDeviceRow / state.dpr / unit) * unit;
  const targetCss = repair ?? Math.max(0, Math.min(gridTarget, maxScroll));
  const frameBottom =
    Math.round(targetCss * state.dpr) + state.frameHeightDeviceRows;
  const end = endDeviceRow(state);
  const reachesEndInsideBand =
    frameBottom - state.hudBandDeviceRows < end && end <= frameBottom;
  const hidden =
    state.grabs === 0 ||
    state.hiddenMode ||
    repair !== null ||
    reachesEndInsideBand;

  return {
    kind: "grab",
    index: state.grabs,
    targetCss,
    hidden,
    repair: repair !== null,
  };
};

/**
 * Returns the next grab, or the final coverage result once no rows remain, the
 * grab budget is spent, or an anomaly ended the run.
 */
export const nextGrab = (state: StitchState): StitchStep => {
  if (state.stop !== null) {
    return doneFor(state, state.stop);
  }

  const end = endDeviceRow(state);
  if (state.lastWrittenDeviceRow >= end) {
    const shortOfTarget =
      state.lastWrittenDeviceRow <
      Math.min(
        Math.round(state.pageHeightCss * state.dpr),
        cropBottomDeviceRow(state)
      );
    return doneFor(
      state,
      shortOfTarget ? stopTruncated("row-cap") : STOP_COMPLETE
    );
  }

  if (state.grabs >= MAX_STITCH_GRABS) {
    return doneFor(state, stopTruncated("grab-cap"));
  }

  return deriveGrab(state);
};

/**
 * Records what a grab actually produced. Returns the next state and, when the
 * grab contributed rows, one span in output and source device-row space. The
 * span is always the highest not-yet-written rows, so I18 holds by
 * construction.
 */
export const recordGrab = (
  state: StitchState,
  observation: GrabObservation
): { readonly state: StitchState; readonly write?: RowSpan } => {
  if (state.stop !== null) {
    throw new Error("coverage: stopped");
  }
  if (state.lastWrittenDeviceRow >= endDeviceRow(state)) {
    throw new Error("coverage: no rows left");
  }
  if (state.grabs >= MAX_STITCH_GRABS) {
    throw new Error("coverage: grab budget spent");
  }

  const request = deriveGrab(state);
  const expectedFrame = state.viewportHeightCss * state.dpr;
  const actualFrame = observation.frameHeightDeviceRows;
  const grabs = state.grabs + 1;

  if (
    !(
      Number.isInteger(actualFrame) &&
      actualFrame > 0 &&
      Math.abs(actualFrame - expectedFrame) <= 1
    )
  ) {
    return {
      state: {
        ...state,
        grabs,
        stop: stopFailed({
          kind: "zoom-changed",
          expectedDeviceRows: Math.round(expectedFrame),
          actualDeviceRows: actualFrame,
        }),
      },
    };
  }
  if (observation.compositorFull === true) {
    return {
      state: { ...state, grabs, stop: stopTruncated("compressed-cap") },
    };
  }

  assertNumber(observation.scrollYCss, "scrollYCss", FINITE);
  assertNumber(observation.pageHeightCss, "pageHeightCss");
  assertNumber(observation.hudBandDeviceRows, "hudBandDeviceRows");

  const pageHeightCss = Math.max(
    state.pageHeightCss,
    observation.pageHeightCss
  );
  const hudBandDeviceRows = Math.max(
    state.hudBandDeviceRows,
    observation.hudBandDeviceRows
  );
  const scrollYCss = Math.max(0, observation.scrollYCss);
  const top = sliceGeometry(
    scrollYCss,
    state.viewportHeightCss,
    pageHeightCss,
    state.dpr
  ).destY;
  const cleanEnd = Math.min(
    Math.round(pageHeightCss * state.dpr),
    cropBottomDeviceRow(state),
    state.maxDeviceRows,
    request.hidden ? top + actualFrame : top + actualFrame - hudBandDeviceRows
  );
  const lastRow = state.lastWrittenDeviceRow;

  let hiddenMode =
    state.hiddenMode || hudBandDeviceRows >= HUD_HIDDEN_THRESHOLD * actualFrame;
  let { previousSettledCss, pendingRepairCss } = state;
  let stop: StitchStop | null = null;
  let write: RowSpan | undefined;

  if (top > lastRow) {
    hiddenMode = true;
    if (request.repair) {
      stop = stopTruncated("gap");
    } else if (
      previousSettledCss !== null &&
      Math.round(previousSettledCss * state.dpr) + actualFrame > lastRow
    ) {
      pendingRepairCss = previousSettledCss;
    } else {
      stop = stopTruncated("gap");
    }
  } else if (cleanEnd <= lastRow) {
    if (request.hidden) {
      stop = stopTruncated("stall");
    } else {
      hiddenMode = true;
      pendingRepairCss = request.targetCss;
    }
  } else {
    previousSettledCss = scrollYCss;
    pendingRepairCss = null;
    write = {
      destStart: lastRow,
      destEnd: cleanEnd,
      srcStart: lastRow - top,
      srcEnd: cleanEnd - top,
    };
  }

  return {
    state: {
      ...state,
      pageHeightCss,
      hudBandDeviceRows,
      frameHeightDeviceRows: actualFrame,
      lastWrittenDeviceRow: write === undefined ? lastRow : cleanEnd,
      previousSettledCss,
      pendingRepairCss,
      hiddenMode,
      grabs,
      stop,
    },
    ...(write === undefined ? {} : { write }),
  };
};

/**
 * Plans the vertical slices for a one-pass capture. Coverage stops at the page
 * end, the crop bottom, or `maxDeviceRows`, whichever comes first; the output
 * canvas limits are never consulted here.
 */
export const planRectChunks = (input: RectChunkInput): RectChunkPlan => {
  assertNumber(input.pageHeightCss, "pageHeightCss");
  assertNumber(input.dpr, "dpr", POSITIVE);
  assertNumber(input.maxChunkDevicePx, "maxChunkDevicePx", POSITIVE_INTEGER);
  assertNumber(input.maxDeviceRows, "maxDeviceRows", POSITIVE_INTEGER);

  const crop = input.cropCss ?? null;
  if (crop !== null) {
    assertNumber(crop.top, "cropCss.top");
    assertNumber(crop.height, "cropCss.height", POSITIVE);
  }

  const unit = wholePixelUnit(input.dpr);
  const rowCapCss = Math.floor(input.maxDeviceRows / input.dpr / unit) * unit;
  const cropBottomCss =
    crop === null
      ? input.pageHeightCss
      : Math.min(input.pageHeightCss, crop.top + crop.height);
  const coveredCssHeight = Math.min(cropBottomCss, rowCapCss);
  const chunks = screenshotChunks(
    coveredCssHeight,
    input.dpr,
    input.maxChunkDevicePx
  );

  return {
    chunks:
      crop === null
        ? chunks
        : chunks.filter((chunk) => chunk.y + chunk.height > crop.top),
    coveredCssHeight,
    truncated: coveredCssHeight < cropBottomCss,
  };
};
