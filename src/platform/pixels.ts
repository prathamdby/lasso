/*
 * The only module that touches bitmap decoding, canvas drawing, strip readback,
 * and encoding. Callers work with `DecodedFrame` and `Surface` values; they
 * never see an `ImageBitmap`, an `OffscreenCanvas`, or a canvas context.
 *
 * `createBrowserPixelBackend` is the production backend.
 * `createMemoryPixelBackend` is a pure RGBA implementation of the same
 * interface for deterministic tests: it performs real pixel work and counts
 * every bitmap and surface so tests can assert that nothing leaks.
 */

export type ImageMime = "image/png" | "image/jpeg" | "image/webp";

export interface CropRect {
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
}

export interface SourceRect {
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
}

export interface DestRect {
  readonly dx: number;
  readonly dy: number;
  readonly dw: number;
  readonly dh: number;
}

export interface DecodedFrame {
  readonly width: number;
  readonly height: number;
  readonly close: () => void;
}

export interface Surface {
  readonly width: number;
  readonly height: number;
  readonly draw: (frame: DecodedFrame, src: SourceRect, dst: DestRect) => void;
  readonly fill: (color: string) => void;
  readonly readRows: (sy: number, rows: number) => Uint8ClampedArray;
  readonly encode: (mime: ImageMime, quality?: number) => Promise<Blob>;
  readonly release: () => void;
}

export interface PixelBackend {
  readonly decode: (blob: Blob, crop?: CropRect) => Promise<DecodedFrame>;
  readonly createSurface: (width: number, height: number) => Surface;
}

export interface RgbaFrame {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

/**
 * Cumulative counters plus active gauges. A clean run has
 * `openBitmaps === closedBitmaps` and
 * `openSurfaces === releasedSurfaces`.
 */
export interface MemoryPixelStats {
  readonly openBitmaps: number;
  readonly closedBitmaps: number;
  readonly openSurfaces: number;
  readonly releasedSurfaces: number;
  readonly activeBitmaps: number;
  readonly activeSurfaces: number;
}

export interface MemoryPixelBackendOptions {
  readonly supportedEncoders?: readonly string[];
  readonly onStats?: (stats: MemoryPixelStats) => void;
}

export interface MemoryPixelBackend extends PixelBackend {
  readonly stats: MemoryPixelStats;
}

const IS_TEST = import.meta.env.MODE === "test";
const BYTES_PER_PIXEL = 4;
const CHANNEL_MAX = 255;
const ALPHA_MAX = 1;
const FRAME_MAGIC = [0x4c, 0x53, 0x52, 0x46] as const;
const FRAME_HEADER_BYTES = 12;
const FRAME_WIDTH_OFFSET = 4;
const FRAME_HEIGHT_OFFSET = 8;
const DEFAULT_ENCODERS: readonly ImageMime[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
];
const HEX_PATTERN = /^[0-9a-f]+$/u;
const TRANSPARENT_COLOR = "transparent";

interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

interface MutableMemoryPixelStats {
  openBitmaps: number;
  closedBitmaps: number;
  openSurfaces: number;
  releasedSurfaces: number;
}

type FrameSource =
  | { readonly kind: "bitmap"; readonly bitmap: ImageBitmap }
  | { readonly kind: "rgba"; readonly raster: RgbaFrame };

const FRAME_SOURCE: unique symbol = Symbol("lasso.frameSource");

interface FrameWithSource extends DecodedFrame {
  readonly [FRAME_SOURCE]: FrameSource;
}

const hasFrameSource = (frame: DecodedFrame): frame is FrameWithSource =>
  FRAME_SOURCE in frame;

const sourceOf = (frame: DecodedFrame): FrameSource => {
  if (!hasFrameSource(frame)) {
    throw new TypeError("Frame was not created by this pixel backend");
  }
  return frame[FRAME_SOURCE];
};

const assertInteger = (name: string, value: number): void => {
  if (!Number.isInteger(value)) {
    throw new RangeError(`${name} must be an integer`);
  }
};

const assertPositiveInteger = (name: string, value: number): void => {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
};

const assertRowCount = (rows: number): void => {
  assertPositiveInteger("rows", rows);
};

const validateCrop = (crop: CropRect): void => {
  assertInteger("crop.sx", crop.sx);
  assertInteger("crop.sy", crop.sy);
  assertPositiveInteger("crop.sw", crop.sw);
  assertPositiveInteger("crop.sh", crop.sh);
};

const clampByte = (value: number): number =>
  Math.min(CHANNEL_MAX, Math.max(0, Math.round(value)));

const clampAlpha = (value: number): number =>
  Math.min(ALPHA_MAX, Math.max(0, value));

const parseHexChannel = (hex: string, start: number, width: number): number => {
  const value = Number.parseInt(hex.slice(start, start + width), 16);
  return width === 1 ? value * 17 : value;
};

const parseHexColor = (hex: string): RgbaColor => {
  if (!HEX_PATTERN.test(hex)) {
    throw new Error(`Unsupported color "#${hex}"`);
  }

  switch (hex.length) {
    case 3: {
      return {
        r: parseHexChannel(hex, 0, 1),
        g: parseHexChannel(hex, 1, 1),
        b: parseHexChannel(hex, 2, 1),
        a: CHANNEL_MAX,
      };
    }
    case 4: {
      return {
        r: parseHexChannel(hex, 0, 1),
        g: parseHexChannel(hex, 1, 1),
        b: parseHexChannel(hex, 2, 1),
        a: parseHexChannel(hex, 3, 1),
      };
    }
    case 6: {
      return {
        r: parseHexChannel(hex, 0, 2),
        g: parseHexChannel(hex, 2, 2),
        b: parseHexChannel(hex, 4, 2),
        a: CHANNEL_MAX,
      };
    }
    case 8: {
      return {
        r: parseHexChannel(hex, 0, 2),
        g: parseHexChannel(hex, 2, 2),
        b: parseHexChannel(hex, 4, 2),
        a: parseHexChannel(hex, 6, 2),
      };
    }
    default: {
      throw new Error(`Unsupported color "#${hex}"`);
    }
  }
};

const parseRgbColor = (color: string): RgbaColor => {
  const isRgb = color.startsWith("rgb(") || color.startsWith("rgba(");
  if (!isRgb || !color.endsWith(")")) {
    throw new TypeError(`Unsupported color "${color}"`);
  }

  const body = color.slice(color.indexOf("(") + 1, -1);
  const parts = body.split(",").map((part) => Number(part.trim()));
  const [red, green, blue, alpha] = parts;
  if (
    (parts.length !== 3 && parts.length !== 4) ||
    red === undefined ||
    green === undefined ||
    blue === undefined
  ) {
    throw new TypeError(`Unsupported color "${color}"`);
  }
  if (
    !Number.isFinite(red) ||
    !Number.isFinite(green) ||
    !Number.isFinite(blue)
  ) {
    throw new TypeError(`Unsupported color "${color}"`);
  }

  const alphaValue = alpha === undefined ? ALPHA_MAX : alpha;
  if (!Number.isFinite(alphaValue)) {
    throw new TypeError(`Unsupported color "${color}"`);
  }

  return {
    r: clampByte(red),
    g: clampByte(green),
    b: clampByte(blue),
    a: Math.round(clampAlpha(alphaValue) * CHANNEL_MAX),
  };
};

const parseColor = (color: string): RgbaColor => {
  const value = color.trim().toLowerCase();
  if (value === TRANSPARENT_COLOR) {
    return { r: 0, g: 0, b: 0, a: 0 };
  }
  if (value.startsWith("#")) {
    return parseHexColor(value.slice(1));
  }
  return parseRgbColor(value);
};

const blendInto = (
  target: Uint8ClampedArray,
  offset: number,
  red: number,
  green: number,
  blue: number,
  alpha: number
): void => {
  if (alpha === 0) {
    return;
  }
  if (alpha === CHANNEL_MAX) {
    target[offset] = red;
    target[offset + 1] = green;
    target[offset + 2] = blue;
    target[offset + 3] = CHANNEL_MAX;
    return;
  }

  const sourceAlpha = alpha / CHANNEL_MAX;
  const destinationAlpha = (target[offset + 3] ?? 0) / CHANNEL_MAX;
  const outAlpha = sourceAlpha + destinationAlpha * (1 - sourceAlpha);
  if (outAlpha === 0) {
    return;
  }

  const blend = (source: number, destination: number): number =>
    Math.round(
      (source * sourceAlpha +
        destination * destinationAlpha * (1 - sourceAlpha)) /
        outAlpha
    );

  target[offset] = blend(red, target[offset] ?? 0);
  target[offset + 1] = blend(green, target[offset + 1] ?? 0);
  target[offset + 2] = blend(blue, target[offset + 2] ?? 0);
  target[offset + 3] = Math.round(outAlpha * CHANNEL_MAX);
};

const fillRaster = (raster: RgbaFrame, color: RgbaColor): void => {
  for (let offset = 0; offset < raster.data.length; offset += BYTES_PER_PIXEL) {
    blendInto(raster.data, offset, color.r, color.g, color.b, color.a);
  }
};

interface DrawClip {
  readonly sourceLeft: number;
  readonly sourceTop: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly destLeft: number;
  readonly destTop: number;
  readonly destWidth: number;
  readonly destHeight: number;
}

const clipDraw = (
  source: RgbaFrame,
  src: SourceRect,
  dst: DestRect
): DrawClip | null => {
  const values = [
    src.sx,
    src.sy,
    src.sw,
    src.sh,
    dst.dx,
    dst.dy,
    dst.dw,
    dst.dh,
  ];
  if (values.some((value) => !Number.isFinite(value))) {
    throw new TypeError("Draw rectangles must contain finite numbers");
  }
  if (src.sw <= 0 || src.sh <= 0 || dst.dw <= 0 || dst.dh <= 0) {
    return null;
  }

  const sourceLeft = Math.max(0, src.sx);
  const sourceTop = Math.max(0, src.sy);
  const sourceRight = Math.min(source.width, src.sx + src.sw);
  const sourceBottom = Math.min(source.height, src.sy + src.sh);
  if (sourceRight <= sourceLeft || sourceBottom <= sourceTop) {
    return null;
  }

  const scaleX = dst.dw / src.sw;
  const scaleY = dst.dh / src.sh;
  const sourceWidth = sourceRight - sourceLeft;
  const sourceHeight = sourceBottom - sourceTop;

  return {
    sourceLeft,
    sourceTop,
    sourceWidth,
    sourceHeight,
    destLeft: dst.dx + (sourceLeft - src.sx) * scaleX,
    destTop: dst.dy + (sourceTop - src.sy) * scaleY,
    destWidth: sourceWidth * scaleX,
    destHeight: sourceHeight * scaleY,
  };
};

const drawRaster = (
  target: RgbaFrame,
  source: RgbaFrame,
  src: SourceRect,
  dst: DestRect
): void => {
  const clip = clipDraw(source, src, dst);
  if (clip === null) {
    return;
  }

  const startX = Math.max(0, Math.floor(clip.destLeft));
  const endX = Math.min(
    target.width,
    Math.ceil(clip.destLeft + clip.destWidth)
  );
  const startY = Math.max(0, Math.floor(clip.destTop));
  const endY = Math.min(
    target.height,
    Math.ceil(clip.destTop + clip.destHeight)
  );

  for (let y = startY; y < endY; y += 1) {
    const v = (y + 0.5 - clip.destTop) / clip.destHeight;
    if (v < 0 || v >= 1) {
      continue;
    }

    const sourceY =
      clip.sourceTop +
      Math.min(clip.sourceHeight - 1, Math.floor(v * clip.sourceHeight));
    const sourceRow = sourceY * source.width * BYTES_PER_PIXEL;
    const targetRow = y * target.width * BYTES_PER_PIXEL;

    for (let x = startX; x < endX; x += 1) {
      const u = (x + 0.5 - clip.destLeft) / clip.destWidth;
      if (u < 0 || u >= 1) {
        continue;
      }

      const sourceX =
        clip.sourceLeft +
        Math.min(clip.sourceWidth - 1, Math.floor(u * clip.sourceWidth));
      const sourceOffset = sourceRow + sourceX * BYTES_PER_PIXEL;
      const targetOffset = targetRow + x * BYTES_PER_PIXEL;

      blendInto(
        target.data,
        targetOffset,
        source.data[sourceOffset] ?? 0,
        source.data[sourceOffset + 1] ?? 0,
        source.data[sourceOffset + 2] ?? 0,
        source.data[sourceOffset + 3] ?? 0
      );
    }
  }
};

const readRasterRows = (
  raster: RgbaFrame,
  sy: number,
  rows: number
): Uint8ClampedArray => {
  assertInteger("sy", sy);
  assertRowCount(rows);

  const rowBytes = raster.width * BYTES_PER_PIXEL;
  const output = new Uint8ClampedArray(rowBytes * rows);
  for (let row = 0; row < rows; row += 1) {
    const sourceRow = sy + row;
    if (sourceRow < 0 || sourceRow >= raster.height) {
      continue;
    }
    const start = sourceRow * rowBytes;
    output.set(raster.data.subarray(start, start + rowBytes), row * rowBytes);
  }
  return output;
};

const createEmptyRaster = (width: number, height: number): RgbaFrame => ({
  width,
  height,
  data: new Uint8ClampedArray(width * height * BYTES_PER_PIXEL),
});

const cropRaster = (raster: RgbaFrame, crop: CropRect): RgbaFrame => {
  validateCrop(crop);

  const left = Math.max(0, crop.sx);
  const top = Math.max(0, crop.sy);
  const right = Math.min(raster.width, crop.sx + crop.sw);
  const bottom = Math.min(raster.height, crop.sy + crop.sh);
  if (right <= left || bottom <= top) {
    throw new RangeError("Crop rectangle does not intersect the frame");
  }

  const width = right - left;
  const height = bottom - top;
  const data = new Uint8ClampedArray(width * height * BYTES_PER_PIXEL);
  for (let row = 0; row < height; row += 1) {
    const sourceStart = ((top + row) * raster.width + left) * BYTES_PER_PIXEL;
    data.set(
      raster.data.subarray(sourceStart, sourceStart + width * BYTES_PER_PIXEL),
      row * width * BYTES_PER_PIXEL
    );
  }

  return { width, height, data };
};

const encodeRgbaFrame = (raster: RgbaFrame, mime: ImageMime): Blob => {
  const bytes = new Uint8Array(FRAME_HEADER_BYTES + raster.data.length);
  bytes.set(FRAME_MAGIC, 0);

  const view = new DataView(bytes.buffer);
  view.setUint32(FRAME_WIDTH_OFFSET, raster.width, true);
  view.setUint32(FRAME_HEIGHT_OFFSET, raster.height, true);
  bytes.set(raster.data, FRAME_HEADER_BYTES);

  return new Blob([bytes], { type: mime });
};

const readRgbaFrame = (bytes: Uint8Array): RgbaFrame => {
  if (bytes.byteLength < FRAME_HEADER_BYTES) {
    throw new RangeError("Frame blob is too short");
  }
  const hasMagic = FRAME_MAGIC.every(
    (expected, index) => bytes[index] === expected
  );
  if (!hasMagic) {
    throw new TypeError("Frame blob is not a Lasso test frame");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(FRAME_WIDTH_OFFSET, true);
  const height = view.getUint32(FRAME_HEIGHT_OFFSET, true);
  if (width === 0 || height === 0) {
    throw new RangeError("Frame blob has an empty dimension");
  }

  const dataLength = width * height * BYTES_PER_PIXEL;
  if (bytes.byteLength !== FRAME_HEADER_BYTES + dataLength) {
    throw new RangeError("Frame blob length does not match its dimensions");
  }

  const data = new Uint8ClampedArray(dataLength);
  data.set(bytes.subarray(FRAME_HEADER_BYTES));
  return { width, height, data };
};

const assertRgbaFrame = (frame: RgbaFrame): void => {
  assertPositiveInteger("width", frame.width);
  assertPositiveInteger("height", frame.height);
  const expected = frame.width * frame.height * BYTES_PER_PIXEL;
  if (frame.data.length !== expected) {
    throw new RangeError(
      `RgbaFrame data must contain ${expected} bytes, received ${frame.data.length}`
    );
  }
};

/**
 * Pack pixels into the blob format accepted by `createMemoryPixelBackend`.
 * The blob's MIME type is metadata only; the bytes are a Lasso test frame.
 */
export const createRgbaFrameBlob = (
  frame: RgbaFrame,
  mime: ImageMime = "image/png"
): Blob => {
  assertRgbaFrame(frame);
  return encodeRgbaFrame(frame, mime);
};

const effectiveMime = (
  encoders: ReadonlySet<string>,
  requested: ImageMime
): ImageMime => (encoders.has(requested) ? requested : "image/png");

const browserDecode = async (
  blob: Blob,
  crop?: CropRect
): Promise<DecodedFrame> => {
  if (IS_TEST && typeof createImageBitmap !== "function") {
    throw new TypeError("createImageBitmap unavailable");
  }
  if (
    IS_TEST &&
    crop !== undefined &&
    (!Number.isInteger(crop.sx) ||
      !Number.isInteger(crop.sy) ||
      !Number.isInteger(crop.sw) ||
      crop.sw <= 0 ||
      !Number.isInteger(crop.sh) ||
      crop.sh <= 0)
  ) {
    throw new RangeError("invalid crop");
  }

  const bitmap =
    crop === undefined
      ? await createImageBitmap(blob)
      : await createImageBitmap(blob, crop.sx, crop.sy, crop.sw, crop.sh);

  let closed = false;
  const frame: FrameWithSource = {
    [FRAME_SOURCE]: { bitmap, kind: "bitmap" },
    close: () => {
      if (!closed) {
        closed = true;
        bitmap.close();
      }
    },
    height: bitmap.height,
    width: bitmap.width,
  };
  return frame;
};

const browserCreateSurface = (width: number, height: number): Surface => {
  if (IS_TEST && typeof OffscreenCanvas !== "function") {
    throw new TypeError("OffscreenCanvas unavailable");
  }
  if (
    IS_TEST &&
    (!Number.isInteger(width) ||
      width <= 0 ||
      !Number.isInteger(height) ||
      height <= 0)
  ) {
    throw new RangeError("invalid surface size");
  }

  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (context === null) {
    canvas.width = 0;
    canvas.height = 0;
    throw new Error("no 2D context");
  }

  const assertOpen = (): void => {
    if (canvas.width === 0 || canvas.height === 0) {
      throw new Error("Surface has been released");
    }
  };

  return {
    get width(): number {
      return canvas.width;
    },
    get height(): number {
      return canvas.height;
    },
    draw: (frame, src, dst) => {
      assertOpen();
      const source = sourceOf(frame);
      if (source.kind !== "bitmap") {
        throw new TypeError("browser surface needs a bitmap frame");
      }
      context.drawImage(
        source.bitmap,
        src.sx,
        src.sy,
        src.sw,
        src.sh,
        dst.dx,
        dst.dy,
        dst.dw,
        dst.dh
      );
    },
    fill: (color) => {
      assertOpen();
      context.fillStyle = color;
      context.fillRect(0, 0, canvas.width, canvas.height);
    },
    readRows: (sy, rows) => {
      assertOpen();
      if (IS_TEST && (!Number.isInteger(rows) || rows <= 0)) {
        throw new RangeError("rows must be a positive integer");
      }
      return context.getImageData(0, sy, canvas.width, rows).data;
    },
    encode: async (mime, quality) => {
      assertOpen();
      return await canvas.convertToBlob({
        type: mime,
        ...(quality === undefined ? {} : { quality }),
      });
    },
    release: () => {
      canvas.width = 0;
      canvas.height = 0;
    },
  };
};

export const createBrowserPixelBackend = (): PixelBackend => ({
  decode: browserDecode,
  createSurface: browserCreateSurface,
});

export const createMemoryPixelBackend = (
  options?: MemoryPixelBackendOptions
): MemoryPixelBackend => {
  const counters: MutableMemoryPixelStats = {
    openBitmaps: 0,
    closedBitmaps: 0,
    openSurfaces: 0,
    releasedSurfaces: 0,
  };
  const encoders = new Set<string>(
    options?.supportedEncoders ?? DEFAULT_ENCODERS
  );
  const notify = (): void => {
    options?.onStats?.(snapshot());
  };
  const snapshot = (): MemoryPixelStats => ({
    openBitmaps: counters.openBitmaps,
    closedBitmaps: counters.closedBitmaps,
    openSurfaces: counters.openSurfaces,
    releasedSurfaces: counters.releasedSurfaces,
    activeBitmaps: counters.openBitmaps - counters.closedBitmaps,
    activeSurfaces: counters.openSurfaces - counters.releasedSurfaces,
  });

  const createFrame = (raster: RgbaFrame): DecodedFrame => {
    let closed = false;
    const close = (): void => {
      if (closed) {
        return;
      }
      closed = true;
      counters.closedBitmaps += 1;
      notify();
    };

    counters.openBitmaps += 1;
    notify();

    const frame: FrameWithSource = {
      width: raster.width,
      height: raster.height,
      close,
      [FRAME_SOURCE]: { kind: "rgba", raster },
    };
    return frame;
  };

  const decode = async (blob: Blob, crop?: CropRect): Promise<DecodedFrame> => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const raster = readRgbaFrame(bytes);
    return createFrame(crop === undefined ? raster : cropRaster(raster, crop));
  };

  const createSurface = (width: number, height: number): Surface => {
    assertPositiveInteger("width", width);
    assertPositiveInteger("height", height);

    const raster = createEmptyRaster(width, height);
    let released = false;
    const assertActive = (): void => {
      if (released) {
        throw new Error("Surface has been released");
      }
    };

    counters.openSurfaces += 1;
    notify();

    const surface: Surface = {
      get width(): number {
        return released ? 0 : raster.width;
      },
      get height(): number {
        return released ? 0 : raster.height;
      },
      draw: (frame, src, dst) => {
        assertActive();
        const source = sourceOf(frame);
        if (source.kind !== "rgba") {
          throw new TypeError(
            "Memory surfaces require a frame decoded by the memory backend"
          );
        }
        drawRaster(raster, source.raster, src, dst);
      },
      fill: (color) => {
        assertActive();
        fillRaster(raster, parseColor(color));
      },
      readRows: (sy, rows) => {
        assertActive();
        return readRasterRows(raster, sy, rows);
      },
      encode: async (mime) => {
        assertActive();
        // Match the browser encoder, whose completion is always asynchronous.
        await Promise.resolve();
        return createRgbaFrameBlob(raster, effectiveMime(encoders, mime));
      },
      release: () => {
        if (released) {
          return;
        }
        released = true;
        raster.data.fill(0);
        counters.releasedSurfaces += 1;
        notify();
      },
    };
    return surface;
  };

  return {
    decode,
    createSurface,
    get stats(): MemoryPixelStats {
      return snapshot();
    },
  };
};
