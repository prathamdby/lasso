// Coordinate spaces used by capture.
//
// A rectangle is only meaningful inside one space, so each space carries a
// nominal brand. The brand exists only in the type system; at runtime a rect is
// the plain four-field object the rest of the code expects.

declare const viewportBrand: unique symbol;
declare const docBrand: unique symbol;
declare const deviceBrand: unique symbol;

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

export interface Point {
  readonly x: number;
  readonly y: number;
}

// CSS pixels relative to the visual viewport.
export type ViewportRect = Rect & { readonly [viewportBrand]: "viewport" };

// CSS pixels relative to the document origin.
export type DocRect = Rect & { readonly [docBrand]: "doc" };

// Device pixels relative to the document origin.
export type DeviceRect = Rect & { readonly [deviceBrand]: "device" };

export type ScreenRect = ViewportRect | DocRect;

const makeViewport = (
  x: number,
  y: number,
  width: number,
  height: number
): ViewportRect => ({ x, y, width, height }) as ViewportRect;

const makeDoc = (
  x: number,
  y: number,
  width: number,
  height: number
): DocRect => ({ x, y, width, height }) as DocRect;

const makeDevice = (
  x: number,
  y: number,
  width: number,
  height: number
): DeviceRect => ({ x, y, width, height }) as DeviceRect;

const assertFinite = (value: number, label: string): void => {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${label} must be a finite number`);
  }
};

const assertNonNegative = (value: number, label: string): void => {
  assertFinite(value, label);
  if (value < 0) {
    throw new RangeError(`${label} must not be negative`);
  }
};

const assertSize = (size: Size, label: string): void => {
  assertNonNegative(size.width, `${label}.width`);
  assertNonNegative(size.height, `${label}.height`);
};

const assertRect = (rect: Rect, label: string): void => {
  assertFinite(rect.x, `${label}.x`);
  assertFinite(rect.y, `${label}.y`);
  assertNonNegative(rect.width, `${label}.width`);
  assertNonNegative(rect.height, `${label}.height`);
};

const assertPoint = (point: Point, label: string): void => {
  assertFinite(point.x, `${label}.x`);
  assertFinite(point.y, `${label}.y`);
};

export const viewportRect = (
  x: number,
  y: number,
  width: number,
  height: number
): ViewportRect => {
  assertRect({ x, y, width, height }, "viewportRect");
  return makeViewport(x, y, width, height);
};

export const docRect = (
  x: number,
  y: number,
  width: number,
  height: number
): DocRect => {
  assertRect({ x, y, width, height }, "docRect");
  return makeDoc(x, y, width, height);
};

export const deviceRect = (
  x: number,
  y: number,
  width: number,
  height: number
): DeviceRect => {
  assertRect({ x, y, width, height }, "deviceRect");
  return makeDevice(x, y, width, height);
};

export const toDoc = (rect: ViewportRect, scroll: Point): DocRect => {
  assertRect(rect, "rect");
  assertPoint(scroll, "scroll");
  return makeDoc(rect.x + scroll.x, rect.y + scroll.y, rect.width, rect.height);
};

export const toViewport = (rect: DocRect, scroll: Point): ViewportRect => {
  assertRect(rect, "rect");
  assertPoint(scroll, "scroll");
  return makeViewport(
    rect.x - scroll.x,
    rect.y - scroll.y,
    rect.width,
    rect.height
  );
};

export const toDevice = (rect: ScreenRect, dpr: number): DeviceRect => {
  assertRect(rect, "rect");
  assertFinite(dpr, "dpr");
  if (dpr <= 0) {
    throw new RangeError("dpr must be greater than zero");
  }
  return makeDevice(
    rect.x * dpr,
    rect.y * dpr,
    rect.width * dpr,
    rect.height * dpr
  );
};

export const union = <T extends Rect>(rects: readonly T[]): T => {
  const [first] = rects;
  if (first === undefined) {
    throw new RangeError("union requires at least one rect");
  }

  let left = first.x;
  let top = first.y;
  let right = first.x + first.width;
  let bottom = first.y + first.height;

  for (const rect of rects) {
    assertRect(rect, "rect");
    left = Math.min(left, rect.x);
    top = Math.min(top, rect.y);
    right = Math.max(right, rect.x + rect.width);
    bottom = Math.max(bottom, rect.y + rect.height);
  }

  return { x: left, y: top, width: right - left, height: bottom - top } as T;
};

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

export const normalize = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  bounds: Size
): ViewportRect => {
  assertFinite(x1, "x1");
  assertFinite(y1, "y1");
  assertFinite(x2, "x2");
  assertFinite(y2, "y2");
  assertSize(bounds, "bounds");

  const left = clamp(Math.min(x1, x2), 0, bounds.width);
  const top = clamp(Math.min(y1, y2), 0, bounds.height);
  const right = clamp(Math.max(x1, x2), 0, bounds.width);
  const bottom = clamp(Math.max(y1, y2), 0, bounds.height);

  return makeViewport(left, top, right - left, bottom - top);
};

const fitAxis = (
  start: number,
  end: number,
  min: number,
  limit: number,
  center: number
): { readonly origin: number; readonly size: number } => {
  const available = Math.max(0, end - start);
  if (available >= min) {
    return { origin: start, size: available };
  }

  const size = Math.min(min, limit);
  const origin = clamp(center - size / 2, 0, Math.max(0, limit - size));
  return { origin, size };
};

export const outset = <T extends Rect>(
  rect: T,
  outsetPx: number,
  bounds: Size,
  minSize = 1
): T => {
  assertRect(rect, "rect");
  assertSize(bounds, "bounds");
  assertNonNegative(outsetPx, "outsetPx");
  assertNonNegative(minSize, "minSize");

  const horizontal = fitAxis(
    Math.max(0, rect.x - outsetPx),
    Math.min(bounds.width, rect.x + rect.width + outsetPx),
    minSize,
    bounds.width,
    rect.x + rect.width / 2
  );
  const vertical = fitAxis(
    Math.max(0, rect.y - outsetPx),
    Math.min(bounds.height, rect.y + rect.height + outsetPx),
    minSize,
    bounds.height,
    rect.y + rect.height / 2
  );

  return {
    x: horizontal.origin,
    y: vertical.origin,
    width: horizontal.size,
    height: vertical.size,
  } as T;
};
