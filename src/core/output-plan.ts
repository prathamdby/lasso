import { stitchCanvasFor } from "./geometry";

/*
 * Output limits and format policy. Every number a downstream encoder or
 * compositor needs is decided here, before the final height is known:
 * band and strip sizes for PNG streaming, part sizes for JPEG/WebP, the
 * output width and its cap, and the actual MIME after encoder fallbacks.
 */

const BYTES_PER_PIXEL = 4;
const BYTES_PER_MEBIBYTE = 1024 * 1024;

export const BAND_BYTES = 32 * BYTES_PER_MEBIBYTE;
export const STRIP_BYTES = 4 * BYTES_PER_MEBIBYTE;
export const PART_BYTES = 128 * BYTES_PER_MEBIBYTE;

// Four times the legacy single-canvas cap: enough for 40,000 CSS px at DPR 3.
export const MAX_OUTPUT_DEVICE_ROWS = 131_072;
export const MAX_PNG_COMPRESSED_BYTES = 256 * BYTES_PER_MEBIBYTE;

export const WEBP_MAX_DIM = 16_383;
export const JPEG_MAX_DIM = 65_535;
export const DEFAULT_JPEG_QUALITY = 0.92;

const PNG_MIME = "image/png";
const JPEG_MIME = "image/jpeg";
const WEBP_MIME = "image/webp";

const WEBP_UNSUPPORTED_LABEL = "Saved PNG · WebP not supported here";
const JPEG_UNSUPPORTED_LABEL = "Saved PNG · JPEG not supported here";
const WEBP_TOO_WIDE_LABEL = "Saved PNG · too wide for WebP";

export type OutputFormat = "jpeg" | "png" | "webp";
export type OutputAction = "copy" | "save";
export type OutputMime = typeof JPEG_MIME | typeof PNG_MIME | typeof WEBP_MIME;
export type OutputExtension = "jpg" | "png" | "webp";

export interface CanvasLimits {
  readonly maxCanvasArea: number;
  readonly maxCanvasDim: number;
}

export interface EncoderSupport {
  readonly jpeg: boolean;
  readonly webp: boolean;
}

export interface PlanOutputInput {
  readonly source: "fullpage" | "single";
  readonly widthDev: number;
  readonly format: OutputFormat;
  readonly action: OutputAction;
  readonly limits: CanvasLimits;
  readonly encoders: EncoderSupport;
  readonly measuredHeightCss?: number;
  readonly viewportHeightCss?: number;
  readonly dpr?: number;
  readonly widthCss?: number;
  readonly rtl?: boolean;
}

export interface SingleFramePlan {
  readonly kind: "single";
  readonly mime: OutputMime;
  readonly extension: OutputExtension;
  readonly widthDev: number;
  readonly widthCropped: boolean;
  readonly cropFromRight: boolean;
  readonly label?: string;
  readonly notice?: string;
}

export interface PngStreamPlan {
  readonly kind: "png-stream";
  readonly mime: typeof PNG_MIME;
  readonly extension: "png";
  readonly widthDev: number;
  readonly widthCropped: boolean;
  readonly cropFromRight: boolean;
  readonly bandRows: number;
  readonly stripRows: number;
  readonly maxCompressedBytes: number;
  readonly maxDeviceRows: number;
  readonly label?: string;
  readonly notice?: string;
}

export interface PartsPlan {
  readonly kind: "parts";
  readonly mime: typeof JPEG_MIME | typeof WEBP_MIME;
  readonly extension: "jpg" | "webp";
  readonly widthDev: number;
  readonly widthCropped: boolean;
  readonly cropFromRight: boolean;
  readonly partRows: number;
  readonly firstPartRows: number;
  readonly label?: string;
  readonly notice?: string;
}

export type OutputPlan = PartsPlan | PngStreamPlan | SingleFramePlan;

interface ResolvedWidth {
  readonly widthDev: number;
  readonly widthCropped: boolean;
  readonly cropFromRight: boolean;
  readonly notice: string | null;
}

interface ResolvedFormat {
  readonly mime: OutputMime;
  readonly label: string | null;
}

const MIME_BY_FORMAT: Readonly<Record<OutputFormat, OutputMime>> = {
  jpeg: JPEG_MIME,
  png: PNG_MIME,
  webp: WEBP_MIME,
};

const assertPositiveInteger = (value: number, label: string): void => {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`invalid ${label}`);
  }
};

/**
 * Maps an encoded MIME type to the filename extension. Labels and file names
 * always follow the blob's actual type (I20), never the requested format.
 */
export const extensionForMime = (mime: OutputMime): OutputExtension => {
  if (mime === PNG_MIME) {
    return "png";
  }
  if (mime === JPEG_MIME) {
    return "jpg";
  }
  if (mime === WEBP_MIME) {
    return "webp";
  }
  throw new RangeError(`invalid MIME ${mime}`);
};

const resolveWidth = (
  requestedWidthDev: number,
  limits: CanvasLimits,
  rtl: boolean
): ResolvedWidth => {
  const widthCap = Math.min(
    limits.maxCanvasDim,
    Math.floor(BAND_BYTES / BYTES_PER_PIXEL)
  );
  if (requestedWidthDev <= widthCap) {
    return {
      cropFromRight: false,
      notice: null,
      widthCropped: false,
      widthDev: requestedWidthDev,
    };
  }
  return {
    cropFromRight: rtl,
    notice: `Cropped to ${widthCap.toLocaleString("en-US")} px wide`,
    widthCropped: true,
    widthDev: widthCap,
  };
};

const resolveFormat = (
  format: OutputFormat,
  action: OutputAction,
  encoders: EncoderSupport
): ResolvedFormat => {
  // I1: clipboard copies are always lossless PNG, whatever was requested.
  if (action === "copy") {
    return { label: null, mime: PNG_MIME };
  }
  if (format === "webp" && !encoders.webp) {
    return { label: WEBP_UNSUPPORTED_LABEL, mime: PNG_MIME };
  }
  if (format === "jpeg" && !encoders.jpeg) {
    return { label: JPEG_UNSUPPORTED_LABEL, mime: PNG_MIME };
  }
  return { label: null, mime: MIME_BY_FORMAT[format] };
};

const pngStreamPlan = (
  width: ResolvedWidth,
  label: string | null
): PngStreamPlan => {
  const bytesPerRow = width.widthDev * BYTES_PER_PIXEL;
  return {
    bandRows: Math.max(1, Math.floor(BAND_BYTES / bytesPerRow)),
    cropFromRight: width.cropFromRight,
    extension: "png",
    kind: "png-stream",
    maxCompressedBytes: MAX_PNG_COMPRESSED_BYTES,
    maxDeviceRows: MAX_OUTPUT_DEVICE_ROWS,
    mime: PNG_MIME,
    ...(label === null ? {} : { label }),
    ...(width.notice === null ? {} : { notice: width.notice }),
    stripRows: Math.max(1, Math.floor(STRIP_BYTES / bytesPerRow)),
    widthCropped: width.widthCropped,
    widthDev: width.widthDev,
  };
};

const partsPlan = (
  input: PlanOutputInput,
  width: ResolvedWidth,
  mime: typeof JPEG_MIME | typeof WEBP_MIME
): PartsPlan => {
  const formatMaxDim = mime === WEBP_MIME ? WEBP_MAX_DIM : JPEG_MAX_DIM;
  const partRows = Math.max(
    1,
    Math.min(
      input.limits.maxCanvasDim,
      Math.floor(input.limits.maxCanvasArea / width.widthDev),
      Math.floor(PART_BYTES / (width.widthDev * BYTES_PER_PIXEL)),
      formatMaxDim
    )
  );
  const { measuredHeightCss, viewportHeightCss, dpr, widthCss } = input;
  const firstPartRows =
    measuredHeightCss === undefined ||
    viewportHeightCss === undefined ||
    dpr === undefined ||
    widthCss === undefined
      ? partRows
      : Math.min(
          partRows,
          stitchCanvasFor(measuredHeightCss, viewportHeightCss, dpr, widthCss)
        );

  return {
    cropFromRight: width.cropFromRight,
    extension: mime === WEBP_MIME ? "webp" : "jpg",
    firstPartRows,
    kind: "parts",
    mime,
    partRows,
    ...(width.notice === null ? {} : { notice: width.notice }),
    widthCropped: width.widthCropped,
    widthDev: width.widthDev,
  };
};

/**
 * Picks the actual output strategy. Copy always streams PNG (I1); a single
 * frame encodes natively on one surface; full pages stream PNG or split into
 * JPEG/WebP parts. Encoder availability and WebP's 16,383 px dimension limit
 * are resolved here, so callers never renegotiate the format later.
 */
export const planOutput = (input: PlanOutputInput): OutputPlan => {
  assertPositiveInteger(input.limits.maxCanvasDim, "limits.maxCanvasDim");
  assertPositiveInteger(input.limits.maxCanvasArea, "limits.maxCanvasArea");
  assertPositiveInteger(input.widthDev, "widthDev");

  const width = resolveWidth(input.widthDev, input.limits, input.rtl === true);
  const format = resolveFormat(input.format, input.action, input.encoders);
  const fields = {
    ...(format.label === null ? {} : { label: format.label }),
    ...(width.notice === null ? {} : { notice: width.notice }),
  };

  if (input.source === "single") {
    return {
      cropFromRight: width.cropFromRight,
      extension: extensionForMime(format.mime),
      kind: "single",
      mime: format.mime,
      ...fields,
      widthCropped: width.widthCropped,
      widthDev: width.widthDev,
    };
  }
  if (format.mime === PNG_MIME) {
    return pngStreamPlan(width, format.label);
  }
  if (format.mime === WEBP_MIME && width.widthDev > WEBP_MAX_DIM) {
    return pngStreamPlan(width, WEBP_TOO_WIDE_LABEL);
  }
  return partsPlan(input, width, format.mime);
};
