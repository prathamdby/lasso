import { FailureError } from "../core/failure";
import { DEFAULT_JPEG_QUALITY } from "../core/output-plan";
import type { PartsPlan, PngStreamPlan } from "../core/output-plan";
import type { Scope } from "../core/scope";
import { iterate } from "../core/steps";
import type { StepOutcome } from "../core/steps";
import type {
  DecodedFrame,
  ImageMime,
  PixelBackend,
  Surface,
} from "../platform/pixels";
import { encodeSurface, fillBackdropIfJpeg, relabelNotice } from "./encode";
import type { EncodedOutput, EncodedPart, EncodePlan } from "./encode";
import { createPngStream } from "./png/png-stream";
import type { PngLevel } from "./png/png-stream";

/*
 * The compositor turns ordered row spans into one encoded output.
 *
 * PNG plans stream through one band surface: rows are copied into the band,
 * flushed in strips through `steps.iterate` so the service worker is never
 * blocked, and the deflated bytes are capped before a band can start.
 *
 * JPEG/WebP plans write into part canvases. A full part is encoded and
 * released before the next one is allocated; the final partial part is
 * trimmed to its exact height. Part one establishes the actual MIME and every
 * later part must agree (I20).
 *
 * Frames passed to `write` are closed here after their rows are copied. Every
 * surface the compositor creates is adopted by the caller's scope, so an
 * abort closes whatever is still alive.
 */

const RGB_CHANNELS = 3;
const PNG_MIME: ImageMime = "image/png";
const DEFAULT_PNG_LEVEL: PngLevel = 3;
const CAP_REASON = "compressed-cap";

export type CompositorPlan = PartsPlan | PngStreamPlan;

export interface WriteSpan {
  /** First destination device row; must equal `rowsWritten()`. */
  readonly destStart: number;
  /** Exclusive end destination row. */
  readonly destEnd: number;
  /** First source row inside the decoded frame. */
  readonly srcStart: number;
  /** Exclusive end source row inside the decoded frame. */
  readonly srcEnd: number;
}

export interface CompositorOptions {
  readonly pngLevel?: PngLevel;
  /** Called once per flushed strip so callers can keep the worker alive. */
  readonly onProgress?: () => void;
}

export interface Compositor {
  readonly write: (
    frame: DecodedFrame,
    span: WriteSpan,
    sourceOffsetX?: number
  ) => Promise<void>;
  readonly full: () => boolean;
  readonly rowsWritten: () => number;
  readonly finish: () => Promise<EncodedOutput>;
}

interface Cursor {
  readonly d: number;
  readonly s: number;
  readonly e: number;
}

const invalid = (message = "compositor: invalid"): never => {
  throw new RangeError(message);
};

const assertPlan = (plan: CompositorPlan): void => {
  const valid =
    plan.kind === "png-stream"
      ? [
          plan.widthDev,
          plan.bandRows,
          plan.stripRows,
          plan.maxDeviceRows,
        ].every((value) => Number.isInteger(value) && value > 0) &&
        Number.isInteger(plan.maxCompressedBytes) &&
        plan.maxCompressedBytes >= 0
      : [plan.widthDev, plan.partRows, plan.firstPartRows].every(
          (value) => Number.isInteger(value) && value > 0
        );
  if (!valid) {
    invalid();
  }
};

const assertSpan = (span: WriteSpan, expectedStart: number): void => {
  if (
    ![span.destStart, span.destEnd, span.srcStart, span.srcEnd].every(
      Number.isInteger
    ) ||
    span.destEnd <= span.destStart ||
    span.srcStart < 0 ||
    span.srcEnd - span.srcStart !== span.destEnd - span.destStart
  ) {
    invalid();
  }
  if (span.destStart !== expectedStart) {
    throw new RangeError("compositor: rows not in order");
  }
};

const encodePlanFor = (mime: ImageMime): EncodePlan => ({
  mime,
  ...(mime === "image/jpeg" ? { quality: DEFAULT_JPEG_QUALITY } : {}),
});

/** Walks one span in destination order, taking as many rows as a target allows. */
const walk = async (
  span: WriteSpan,
  signal: AbortSignal,
  take: (srcRow: number, rows: number) => Promise<number>
): Promise<void> => {
  await iterate<Cursor, undefined>(
    { d: span.destStart, s: span.srcStart, e: span.destEnd },
    async (cursor): Promise<StepOutcome<Cursor, undefined>> => {
      if (cursor.d >= cursor.e) {
        return { done: true, value: undefined };
      }
      const rows = await take(cursor.s, cursor.e - cursor.d);
      if (rows === 0) {
        return { done: true, value: undefined };
      }
      return {
        done: false,
        next: { d: cursor.d + rows, s: cursor.s + rows, e: cursor.e },
      };
    },
    signal
  );
};

/** Validates and closes the frame around a span write. */
const frameWriter =
  (
    width: number,
    rowsWritten: () => number,
    run: (
      frame: DecodedFrame,
      span: WriteSpan,
      sourceOffsetX: number
    ) => Promise<void>
  ): Compositor["write"] =>
  async (frame, span, sourceOffsetX = 0) => {
    try {
      assertSpan(span, rowsWritten());
      if (
        !Number.isInteger(sourceOffsetX) ||
        sourceOffsetX < 0 ||
        sourceOffsetX + width > frame.width ||
        span.srcEnd > frame.height
      ) {
        invalid();
      }
      await run(frame, span, sourceOffsetX);
    } finally {
      frame.close();
    }
  };

const streamCompositor = (
  plan: PngStreamPlan,
  backend: PixelBackend,
  scope: Scope,
  options: CompositorOptions
): Compositor => {
  const png = createPngStream({
    width: plan.widthDev,
    level: options.pngLevel ?? DEFAULT_PNG_LEVEL,
  });
  const band = scope.adopt(
    backend.createSurface(plan.widthDev, plan.bandRows),
    (surface) => surface.release()
  );
  const bandCapacityBytes = plan.bandRows * plan.widthDev * RGB_CHANNELS;

  let bandFill = 0;
  let rowCount = 0;
  let isFull = false;
  let finished = false;

  const flushBand = async (): Promise<void> => {
    const rowsToFlush = bandFill;
    if (rowsToFlush === 0) {
      return;
    }
    await iterate<number, undefined>(
      0,
      async (offset): Promise<StepOutcome<number, undefined>> => {
        if (offset >= rowsToFlush) {
          return { done: true, value: undefined };
        }
        const rows = Math.min(plan.stripRows, rowsToFlush - offset);
        png.writeRows(band.readRows(offset, rows), rows);
        options.onProgress?.();
        await Promise.resolve();
        return { done: false, next: offset + rows };
      },
      scope.signal
    );
    bandFill = 0;
  };

  const writeSpan = async (
    frame: DecodedFrame,
    span: WriteSpan,
    sourceOffsetX: number
  ): Promise<void> => {
    scope.signal.throwIfAborted();
    if (finished) {
      throw new Error("compositor: finished");
    }
    if (span.destEnd > plan.maxDeviceRows) {
      invalid();
    }
    if (isFull) {
      return;
    }

    await walk(span, scope.signal, async (srcRow, wanted) => {
      if (
        bandFill === 0 &&
        png.compressedBytes() + bandCapacityBytes > plan.maxCompressedBytes
      ) {
        isFull = true;
        return 0;
      }
      const rows = Math.min(plan.bandRows - bandFill, wanted);
      band.draw(
        frame,
        { sx: sourceOffsetX, sy: srcRow, sw: plan.widthDev, sh: rows },
        { dx: 0, dy: bandFill, dw: plan.widthDev, dh: rows }
      );
      bandFill += rows;
      rowCount += rows;
      if (bandFill === plan.bandRows) {
        await flushBand();
      }
      return rows;
    });
  };

  const finish = async (): Promise<EncodedOutput> => {
    scope.signal.throwIfAborted();
    if (finished) {
      throw new Error("compositor: finished");
    }
    finished = true;

    await flushBand();
    const blob = png.finish();
    band.release();
    const height = rowCount;
    const part: EncodedPart = {
      blob,
      mime: PNG_MIME,
      width: plan.widthDev,
      height,
    };

    return {
      parts: [part],
      mime: PNG_MIME,
      width: plan.widthDev,
      height,
      ...(plan.label === undefined ? {} : { fallbackNotice: plan.label }),
      ...(isFull ? { truncated: true, truncationReason: CAP_REASON } : {}),
    };
  };

  return {
    write: frameWriter(plan.widthDev, () => rowCount, writeSpan),
    full: () => isFull,
    rowsWritten: () => rowCount,
    finish,
  };
};

const partsCompositor = (
  plan: PartsPlan,
  backend: PixelBackend,
  scope: Scope
): Compositor => {
  const parts: EncodedPart[] = [];

  let actualMime: ImageMime | null = null;
  let relabeledFrom: ImageMime | null = null;
  let surface: Surface | null = null;
  let surfaceFill = 0;
  let allocatedParts = 0;
  let rowCount = 0;
  let finished = false;

  const releaseSurface = (): void => {
    surface?.release();
    surface = null;
    surfaceFill = 0;
  };

  /** Part one establishes the real format; every later part must match (I20). */
  const appendPart = (
    target: Surface,
    height: number,
    part: EncodedPart
  ): void => {
    if (actualMime === null) {
      actualMime = part.mime;
      if (part.mime !== plan.mime) {
        relabeledFrom = plan.mime;
      }
    } else if (part.mime !== actualMime) {
      throw new FailureError({
        kind: "encode-mismatch",
        expected: actualMime,
        actual: part.mime,
      });
    }
    parts.push({
      blob: part.blob,
      mime: actualMime,
      width: target.width,
      height,
    });
  };

  const encodeFullPart = async (): Promise<void> => {
    const target = surface;
    if (target === null) {
      return;
    }
    try {
      appendPart(
        target,
        surfaceFill,
        await encodeSurface(target, encodePlanFor(actualMime ?? plan.mime))
      );
    } finally {
      releaseSurface();
    }
  };

  const encodePartialPart = async (): Promise<void> => {
    const target = surface;
    if (target === null) {
      return;
    }
    const height = surfaceFill;
    const mime = actualMime ?? plan.mime;
    const child = scope.child();
    try {
      const frame = await backend.decode(await target.encode(PNG_MIME), {
        sx: 0,
        sy: 0,
        sw: plan.widthDev,
        sh: height,
      });
      child.adopt(frame, (value) => value.close());
      const trimmed = child.adopt(
        backend.createSurface(plan.widthDev, height),
        (value) => value.release()
      );
      fillBackdropIfJpeg(trimmed, mime);
      trimmed.draw(
        frame,
        { sx: 0, sy: 0, sw: plan.widthDev, sh: height },
        { dx: 0, dy: 0, dw: plan.widthDev, dh: height }
      );
      appendPart(
        trimmed,
        height,
        await encodeSurface(trimmed, encodePlanFor(mime))
      );
    } finally {
      releaseSurface();
      await child.close();
    }
  };

  const writeSpan = async (
    frame: DecodedFrame,
    span: WriteSpan,
    sourceOffsetX: number
  ): Promise<void> => {
    scope.signal.throwIfAborted();
    if (finished) {
      throw new Error("compositor: finished");
    }

    await walk(span, scope.signal, async (srcRow, wanted) => {
      if (surface === null) {
        const height =
          allocatedParts === 0 ? plan.firstPartRows : plan.partRows;
        surface = scope.adopt(
          backend.createSurface(plan.widthDev, height),
          (value) => value.release()
        );
        allocatedParts += 1;
        fillBackdropIfJpeg(surface, actualMime ?? plan.mime);
        surfaceFill = 0;
      }
      const target = surface;
      const rows = Math.min(target.height - surfaceFill, wanted);
      target.draw(
        frame,
        { sx: sourceOffsetX, sy: srcRow, sw: plan.widthDev, sh: rows },
        { dx: 0, dy: surfaceFill, dw: plan.widthDev, dh: rows }
      );
      surfaceFill += rows;
      rowCount += rows;
      if (surfaceFill === target.height) {
        await encodeFullPart();
      }
      return rows;
    });
  };

  const finish = async (): Promise<EncodedOutput> => {
    scope.signal.throwIfAborted();
    if (finished) {
      throw new Error("compositor: finished");
    }
    finished = true;

    if (surface !== null) {
      await (surfaceFill === surface.height
        ? encodeFullPart()
        : encodePartialPart());
    }

    const mime = actualMime ?? plan.mime;
    return {
      parts,
      mime,
      width: plan.widthDev,
      height: rowCount,
      ...(relabeledFrom === null
        ? {}
        : {
            relabeledFrom,
            fallbackNotice: relabelNotice(relabeledFrom, mime),
          }),
    };
  };

  return {
    write: frameWriter(plan.widthDev, () => rowCount, writeSpan),
    full: () => false,
    rowsWritten: () => rowCount,
    finish,
  };
};

/**
 * Builds the output strategy named by a full-page plan. The compositor never
 * renegotiates format, band, or part sizes; it enforces what `output-plan`
 * decided and reports when the compressed budget is exhausted.
 */
export const createCompositor = (
  plan: CompositorPlan,
  backend: PixelBackend,
  scope: Scope,
  opts: CompositorOptions = {}
): Compositor => {
  assertPlan(plan);
  if (plan.kind === "png-stream") {
    return streamCompositor(plan, backend, scope, opts);
  }
  return partsCompositor(plan, backend, scope);
};
