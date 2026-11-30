// Pure capture geometry, ported from the v1 implementation without behavior
// changes. Everything here is pure: no DOM, no browser APIs, no ambient state.

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface BorderOffsets {
  readonly top: number;
  readonly left: number;
}

export type ResizeHandle = "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "nw";

export interface ResizeModifiers {
  readonly minSize?: number;
  readonly centered?: boolean;
  readonly preserveAspect?: boolean;
  readonly bounds?: Size;
}

export type Treatment = "release" | "pin" | "hide";

export interface TreatmentOptions {
  readonly seenScrolled?: boolean;
}

export interface ChunkSpec {
  readonly y: number;
  readonly height: number;
}

export interface SliceGeometry {
  readonly destY: number;
  readonly srcHeight: number;
}

// The computed-style subset that can establish a containing block for a fixed
// or absolutely positioned descendant.
export interface StyleLike {
  readonly position?: string;
  readonly transform?: string;
  readonly filter?: string;
  readonly perspective?: string;
  readonly backdropFilter?: string;
  readonly containerType?: string;
  readonly contain?: string;
  readonly willChange?: string;
}

export interface StitchCanvasOptions {
  readonly fixedHeight?: boolean;
}

export const MAX_CANVAS_DIM = 32_767;

// 16384 * 16384, Chrome's safe canvas area.
export const MAX_CANVAS_AREA = 268_435_456;

// Pages that lazy-load on scroll grow while the capture runs, and the stitch
// canvas cannot be resized once allocated. Overshoot the first measurement so
// late content still has somewhere to land.
const GROWTH_FACTOR = 1.25;
const MAX_EXTRA_VIEWPORTS = 8;

// A fixed element covering most of the viewport is a scrim or a modal
// backdrop. Pinning one would tint a viewport-tall band of the output.
const OVERLAY_COVERAGE = 0.85;

// How close to the bottom edge counts as "floating widget", as a share of
// viewport height. Covers the usual 16-32px offsets without catching content.
const BOTTOM_ANCHOR_RATIO = 0.06;

const WHOLE_PIXEL_MAX_UNIT = 100;
const WHOLE_PIXEL_TOLERANCE = 1e-6;
const DEFAULT_CHUNK_DEVICE_PX = 8192;

const UNBOUNDED_SIZE: Size = {
  width: Number.POSITIVE_INFINITY,
  height: Number.POSITIVE_INFINITY,
};

const CONTAINMENT_PATTERN = /\b(?:layout|paint|strict|content)\b/u;
const WILL_CHANGE_PATTERN = /\b(?:transform|filter|perspective)\b/u;

const plannedCanvasHeight = (
  measuredHeight: number,
  viewportHeight: number
): number => {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return measuredHeight;
  }

  const allowance = Math.min(
    measuredHeight * (GROWTH_FACTOR - 1),
    viewportHeight * MAX_EXTRA_VIEWPORTS
  );
  return Math.round(measuredHeight + allowance);
};

// Sizes the stitch canvas from the first slice. Allocation covers the growth
// allowance so lazy-loaded content still lands. Truncation is reported at
// finalize by comparing what was drawn against the page height, so the canvas
// only has to say how tall it can be.
//
// A one-pass render knows the full height up front and nothing scrolls, so it
// passes `fixedHeight` to skip the growth allowance.
export const stitchCanvasFor = (
  measuredHeight: number,
  viewportHeight: number,
  dpr: number,
  width: number,
  options: StitchCanvasOptions = {}
): number => {
  const maxHeight = Math.min(
    MAX_CANVAS_DIM,
    Math.floor(MAX_CANVAS_AREA / width)
  );
  const planned =
    options.fixedHeight === true
      ? measuredHeight
      : plannedCanvasHeight(measuredHeight, viewportHeight);

  return Math.min(Math.round(planned * dpr), maxHeight);
};

// The smallest CSS length whose device-pixel size is a whole number, so chunk
// edges land on pixel boundaries and adjacent chunks cannot leave a seam.
export const wholePixelUnit = (dpr: number): number => {
  for (let unit = 1; unit <= WHOLE_PIXEL_MAX_UNIT; unit += 1) {
    const device = dpr * unit;
    if (Math.abs(device - Math.round(device)) < WHOLE_PIXEL_TOLERANCE) {
      return unit;
    }
  }
  return 1;
};

// Splits a document into clips for `Page.captureScreenshot`. A single capture
// taller than the GPU texture limit repeats its content, so each chunk stays
// under `maxDevicePx`. Every `y` and `height` is a whole number of device
// pixels. The last chunk is rounded up to the same grid; the stitch trims it
// back to the real page height. `width` (CSS px) applies the stitch canvas
// limits to the total.
export const screenshotChunks = (
  contentHeight: number,
  dpr: number,
  maxDevicePx = DEFAULT_CHUNK_DEVICE_PX,
  width?: number
): ChunkSpec[] => {
  if (!(contentHeight > 0) || !(dpr > 0)) {
    return [];
  }

  const unit = wholePixelUnit(dpr);
  const chunkHeight = Math.max(
    unit,
    Math.floor(maxDevicePx / dpr / unit) * unit
  );

  let total = contentHeight;
  if (width !== undefined && width > 0) {
    const maxDeviceHeight = Math.min(
      MAX_CANVAS_DIM,
      Math.floor(MAX_CANVAS_AREA / Math.round(width * dpr))
    );
    const maxCss = Math.floor(maxDeviceHeight / dpr / unit) * unit;
    total = Math.min(total, maxCss);
  }

  const chunks: ChunkSpec[] = [];
  for (let y = 0; y < total; y += chunkHeight) {
    const remaining = Math.ceil((total - y) / unit) * unit;
    chunks.push({ y, height: Math.min(chunkHeight, remaining) });
  }
  return chunks;
};

// Indices of elements whose height followed a viewport height change of
// `delta`. Compares measurements taken before and after resizing the viewport.
// An element sized `100vh` moves by the full delta, `50vh` by half; anything
// that moved by more than the delta reflowed for another reason.
export const viewportSizedIndices = (
  before: readonly (number | null)[],
  after: readonly (number | null)[],
  delta: number
): number[] => {
  const indices: number[] = [];
  const count = Math.min(before.length, after.length);
  for (let index = 0; index < count; index += 1) {
    const beforeValue = before[index];
    const afterValue = after[index];
    if (typeof beforeValue !== "number" || typeof afterValue !== "number") {
      continue;
    }
    if (!Number.isFinite(beforeValue) || !Number.isFinite(afterValue)) {
      continue;
    }
    const change = Math.abs(afterValue - beforeValue);
    if (change >= 1 && change <= Math.abs(delta) + 1) {
      indices.push(index);
    }
  }
  return indices;
};

export const sliceGeometry = (
  scrollY: number,
  viewportHeight: number,
  totalHeight: number,
  dpr: number
): SliceGeometry => {
  const sliceHeight = Math.min(viewportHeight, totalHeight - scrollY);
  return {
    destY: Math.round(scrollY * dpr),
    srcHeight: Math.round(sliceHeight * dpr),
  };
};

export const cropRectForStitch = (
  exportRect: Rect,
  stitchHeight: number
): Rect => {
  if (exportRect.y >= stitchHeight) {
    throw new Error("Crop region is below the captured page area");
  }

  if (exportRect.y + exportRect.height <= stitchHeight) {
    return exportRect;
  }

  return {
    ...exportRect,
    height: stitchHeight - exportRect.y,
  };
};

// Maps a document rect into the coordinate space of its containing block. A
// null container means the document itself; a null border is only valid then.
export const absoluteOffsetFor = (
  targetDocRect: Pick<Rect, "x" | "y">,
  containerDocRect: Pick<Rect, "x" | "y"> | null,
  containerBorder: BorderOffsets | null
): { top: number; left: number } => {
  if (containerDocRect === null) {
    return { top: targetDocRect.y, left: targetDocRect.x };
  }

  if (containerBorder === null) {
    throw new Error("A container rect requires its border offsets");
  }

  return {
    top: targetDocRect.y - (containerDocRect.y + containerBorder.top),
    left: targetDocRect.x - (containerDocRect.x + containerBorder.left),
  };
};

// Decides what a stuck element should become during a full-page capture.
//
//   "release" - a sticky element is already in flow; dropping it to static
//               leaves it at its natural position, no coordinates needed.
//   "pin"     - a fixed element is out of flow, so it needs an absolute
//               position at the document coordinates it occupies now.
//   "hide"    - scrims and floating widgets have no honest document position;
//               pinning one drops it mid-page and reads as a bug.
//
// `seenScrolled` marks a fixed element first seen after the page scrolled. It
// cannot be pinned honestly: its current position is relative to a scroll
// offset that no slice shares, so pinning lands it partway down the page.
export const treatmentFor = (
  position: string,
  rect: Rect | null,
  viewportWidth: number,
  viewportHeight: number,
  options: TreatmentOptions = {}
): Treatment => {
  if (position === "sticky") {
    return "release";
  }
  if (options.seenScrolled === true) {
    return "hide";
  }
  if (rect === null || viewportWidth <= 0 || viewportHeight <= 0) {
    return "pin";
  }

  const coversViewport =
    rect.width >= viewportWidth * OVERLAY_COVERAGE &&
    rect.height >= viewportHeight * OVERLAY_COVERAGE;
  if (coversViewport) {
    return "hide";
  }

  // Chat bubbles, cookie bars and back-to-top buttons sit near the bottom
  // edge, usually with a small margin.
  const bottomGap = viewportHeight - (rect.y + rect.height);
  const anchoredToBottom =
    bottomGap <= viewportHeight * BOTTOM_ANCHOR_RATIO &&
    rect.y > viewportHeight / 2;
  if (anchoredToBottom) {
    return "hide";
  }

  return "pin";
};

const hasNonDefaultValue = (
  value: string | undefined,
  defaultValue: string
): boolean =>
  typeof value === "string" && value !== "" && value !== defaultValue;

// Properties that make an ancestor the containing block of a fixed or
// absolutely positioned descendant. Pinning resolves offsets against this
// ancestor, so missing one puts the element at the wrong origin.
// `contain: content` and `strict` both imply layout and paint containment.
export const establishesContainingBlock = (
  style: StyleLike | null
): boolean => {
  if (style === null) {
    return false;
  }
  if (hasNonDefaultValue(style.position, "static")) {
    return true;
  }
  if (hasNonDefaultValue(style.transform, "none")) {
    return true;
  }
  if (hasNonDefaultValue(style.filter, "none")) {
    return true;
  }
  if (hasNonDefaultValue(style.perspective, "none")) {
    return true;
  }
  if (hasNonDefaultValue(style.backdropFilter, "none")) {
    return true;
  }
  if (hasNonDefaultValue(style.containerType, "normal")) {
    return true;
  }
  if (CONTAINMENT_PATTERN.test(style.contain ?? "")) {
    return true;
  }
  return WILL_CHANGE_PATTERN.test(style.willChange ?? "");
};

const normalizeMinSize = (requested: number | undefined): number => {
  if (requested === undefined || requested === 0 || Number.isNaN(requested)) {
    return 1;
  }
  return requested;
};

const axisDirection = (
  handle: ResizeHandle,
  negativeEdge: "w" | "n",
  positiveEdge: "e" | "s"
): number => {
  if (handle.includes(negativeEdge)) {
    return -1;
  }
  if (handle.includes(positiveEdge)) {
    return 1;
  }
  return 0;
};

const axisAnchor = (
  start: number,
  size: number,
  direction: number,
  centered: boolean
): number => {
  if (centered || direction === 0) {
    return start + size / 2;
  }
  return direction > 0 ? start : start + size;
};

const axisMaxExtent = (
  anchor: number,
  bound: number,
  direction: number,
  centered: boolean
): number => {
  if (centered || direction === 0) {
    return 2 * Math.min(anchor, bound - anchor);
  }
  return direction > 0 ? bound - anchor : anchor;
};

const axisPosition = (
  anchor: number,
  size: number,
  direction: number,
  centered: boolean
): number => {
  if (centered || direction === 0) {
    return anchor - size / 2;
  }
  return direction > 0 ? anchor : anchor - size;
};

const clampAxis = (
  startSize: number,
  proposedSize: number,
  direction: number,
  minSize: number,
  maxExtent: number
): number =>
  direction === 0
    ? startSize
    : Math.max(minSize, Math.min(proposedSize, maxExtent));

export const resizeRect = (
  start: Rect,
  dir: ResizeHandle,
  dx: number,
  dy: number,
  options: ResizeModifiers = {}
): Rect => {
  const minSize = normalizeMinSize(options.minSize);
  const centered = options.centered === true;
  const preserveAspect = options.preserveAspect === true;
  const bounds = options.bounds ?? UNBOUNDED_SIZE;
  const xDirection = axisDirection(dir, "w", "e");
  const yDirection = axisDirection(dir, "n", "s");
  const deltaScale = centered ? 2 : 1;
  const anchorX = axisAnchor(start.x, start.width, xDirection, centered);
  const anchorY = axisAnchor(start.y, start.height, yDirection, centered);
  const maxWidth = axisMaxExtent(anchorX, bounds.width, xDirection, centered);
  const maxHeight = axisMaxExtent(anchorY, bounds.height, yDirection, centered);

  let width = start.width + xDirection * dx * deltaScale;
  let height = start.height + yDirection * dy * deltaScale;

  if (preserveAspect) {
    let xScale: number | null = null;
    if (xDirection !== 0) {
      xScale = 1 + (xDirection * dx * deltaScale) / start.width;
    }
    let yScale: number | null = null;
    if (yDirection !== 0) {
      yScale = 1 + (yDirection * dy * deltaScale) / start.height;
    }
    let scale: number;
    if (xScale !== null && yScale !== null) {
      scale = Math.abs(xScale - 1) >= Math.abs(yScale - 1) ? xScale : yScale;
    } else {
      scale = xScale ?? yScale ?? 1;
    }

    const minScale = Math.max(minSize / start.width, minSize / start.height);
    const maxScale = Math.min(maxWidth / start.width, maxHeight / start.height);
    scale = Math.max(minScale, Math.min(scale, maxScale));
    width = start.width * scale;
    height = start.height * scale;
  } else {
    width = clampAxis(start.width, width, xDirection, minSize, maxWidth);
    height = clampAxis(start.height, height, yDirection, minSize, maxHeight);
  }

  const x = axisPosition(anchorX, width, xDirection, centered);
  const y = axisPosition(anchorY, height, yDirection, centered);

  return { x, y, width, height };
};
