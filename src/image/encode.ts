import { FailureError } from "../core/failure";
import type { Scope } from "../core/scope";
import type {
  CropRect,
  ImageMime,
  PixelBackend,
  Surface,
} from "../platform/pixels";

/*
 * Single-surface encoding: JPEG's white backdrop, the quality constant, and
 * MIME verification.
 *
 * Canvas encoders silently return PNG for an unsupported type (the HTML
 * serialization rule), so every encoded blob's `type` is read here and becomes
 * the reported MIME (I20). The plan's MIME is only a request.
 */

const PNG_MIME: ImageMime = "image/png";
const JPEG_MIME: ImageMime = "image/jpeg";
const WEBP_MIME: ImageMime = "image/webp";

const JPEG_BACKDROP_COLOR = "#ffffff";

const MIME_LABELS: Readonly<Record<ImageMime, string>> = {
  "image/jpeg": "JPEG",
  "image/png": "PNG",
  "image/webp": "WebP",
};

export interface EncodedPart {
  readonly blob: Blob;
  readonly mime: ImageMime;
  readonly width: number;
  readonly height: number;
}

export interface EncodedOutput {
  readonly parts: readonly EncodedPart[];
  readonly mime: ImageMime;
  readonly width: number;
  readonly height: number;
  readonly relabeledFrom?: ImageMime;
  readonly fallbackNotice?: string;
  readonly truncated?: boolean;
  readonly truncationReason?: string;
}

/**
 * What an encoder needs from an output plan. `label` carries an up-front
 * fallback decision made by `output-plan` (for example "Saved PNG · WebP not
 * supported here") into `EncodedOutput.fallbackNotice`.
 */
export interface EncodePlan {
  readonly mime: ImageMime;
  readonly quality?: number;
  readonly label?: string;
}

const isImageMime = (value: string): value is ImageMime =>
  value === PNG_MIME || value === JPEG_MIME || value === WEBP_MIME;

const assertInteger = (name: string, value: number, min?: number): void => {
  if (!Number.isInteger(value) || (min !== undefined && value < min)) {
    throw new RangeError(`encode: ${name} must be an integer`);
  }
};

const assertCrop = (crop: CropRect): void => {
  assertInteger("crop.sx", crop.sx);
  assertInteger("crop.sy", crop.sy);
  assertInteger("crop.sw", crop.sw, 1);
  assertInteger("crop.sh", crop.sh, 1);
  if (crop.sx < 0 || crop.sy < 0) {
    throw new RangeError("encode: crop origin must be non-negative");
  }
};

/**
 * I2: transparent pixels must sit on white before a JPEG encode. Callers that
 * draw into a JPEG surface call this before the first `draw`.
 */
export const fillBackdropIfJpeg = (surface: Surface, mime: ImageMime): void => {
  if (mime === JPEG_MIME) {
    surface.fill(JPEG_BACKDROP_COLOR);
  }
};

/** Human-readable notice for an encoder that substituted another format. */
export const relabelNotice = (
  requested: ImageMime,
  actual: ImageMime
): string =>
  `Saved ${MIME_LABELS[actual]} · ${MIME_LABELS[requested]} not supported here`;

/**
 * I20: the blob's own type wins. An empty type means the platform default,
 * PNG; a type outside the supported set cannot be named or saved, so the run
 * fails instead of shipping a mislabeled file.
 */
const actualMimeFor = (blob: Blob, requested: ImageMime): ImageMime => {
  const declared = blob.type.trim().toLowerCase();
  if (declared === "") {
    return PNG_MIME;
  }
  if (isImageMime(declared)) {
    return declared;
  }
  throw new FailureError({
    actual: declared,
    expected: requested,
    kind: "encode-mismatch",
  });
};

/**
 * Encodes an already-painted surface. Painting callers must call
 * `fillBackdropIfJpeg` before drawing so JPEG output has no transparency
 * (I2); this function only owns the encode and the MIME result (I20).
 */
export const encodeSurface = async (
  surface: Surface,
  plan: EncodePlan
): Promise<EncodedPart> => {
  const blob = await surface.encode(plan.mime, plan.quality);
  return {
    blob,
    height: surface.height,
    mime: actualMimeFor(blob, plan.mime),
    width: surface.width,
  };
};

const outputForPart = (part: EncodedPart, plan: EncodePlan): EncodedOutput => {
  const relabeled = part.mime !== plan.mime;
  const notice = relabeled ? relabelNotice(plan.mime, part.mime) : plan.label;
  return {
    height: part.height,
    mime: part.mime,
    parts: [part],
    width: part.width,
    ...(relabeled ? { relabeledFrom: plan.mime } : {}),
    ...(notice === undefined ? {} : { fallbackNotice: notice }),
  };
};

/**
 * Decodes one frame, crops it to `crop`, and returns a single encoded part.
 * The child scope owns the decoded bitmap and the output surface, so both are
 * released on success, on a thrown error, and when the parent aborts.
 */
export const cropOne = async (
  blob: Blob,
  crop: CropRect,
  plan: EncodePlan,
  backend: PixelBackend,
  scope: Scope
): Promise<EncodedOutput> => {
  assertCrop(crop);
  scope.signal.throwIfAborted();

  const child = scope.child();
  try {
    const frame = await backend.decode(blob);
    child.adopt(frame, (value) => value.close());

    if (crop.sx + crop.sw > frame.width || crop.sy + crop.sh > frame.height) {
      throw new RangeError("encode: crop exceeds the decoded frame");
    }

    const surface = child.adopt(
      backend.createSurface(crop.sw, crop.sh),
      (value) => value.release()
    );
    fillBackdropIfJpeg(surface, plan.mime);
    surface.draw(
      frame,
      { sh: crop.sh, sw: crop.sw, sx: crop.sx, sy: crop.sy },
      { dh: crop.sh, dw: crop.sw, dx: 0, dy: 0 }
    );

    return outputForPart(await encodeSurface(surface, plan), plan);
  } finally {
    await child.close();
  }
};
