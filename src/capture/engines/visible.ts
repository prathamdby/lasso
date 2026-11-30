import { FailureError, declined } from "../../core/failure";
import { DEFAULT_JPEG_QUALITY, planOutput } from "../../core/output-plan";
import type { SingleFramePlan } from "../../core/output-plan";
import { cropOne } from "../../image/encode";
import type { EncodePlan, EncodedOutput } from "../../image/encode";
import type { CropRect } from "../../platform/pixels";
import type { CaptureJob } from "../../protocol/ops";
import { beginPageCapture, contentOffsetXCssFor } from "./types";
import type { CaptureEngine, EngineContext, EnginePageMetrics } from "./types";

/*
 * Single-frame captures: visible area, a picked element, and a freestyle rect.
 *
 * The shutter is the overlay's own hide/show choreography, not a scroll. When
 * a page session exists the host is hidden, two frames pass, and the grab can
 * only happen after the page acknowledged the hidden state (I7). The HUD comes
 * back as soon as the pixels are in hand, before the decode and encode, so the
 * user sees progress during the slow part (§8.2).
 *
 * A restricted page has no overlay session. The visible-area capture still
 * works there with `ctx.page` absent: nothing has to be hidden.
 */

interface RawCrop {
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
}

/**
 * Intersects the requested region with the decoded frame. A selection that
 * hangs off an edge keeps the pixels that actually exist instead of shifting
 * the crop and silently changing what was captured.
 */
const clampCrop = (
  raw: RawCrop,
  frameWidth: number,
  frameHeight: number
): CropRect | null => {
  const left = Math.max(0, Math.round(raw.sx));
  const top = Math.max(0, Math.round(raw.sy));
  const right = Math.min(frameWidth, Math.round(raw.sx + raw.sw));
  const bottom = Math.min(frameHeight, Math.round(raw.sy + raw.sh));
  return right <= left || bottom <= top
    ? null
    : { sh: bottom - top, sw: right - left, sx: left, sy: top };
};

const resolveCrop = (
  job: CaptureJob,
  metrics: EnginePageMetrics | null,
  frameWidth: number,
  frameHeight: number
): CropRect => {
  let raw: RawCrop;
  if (metrics === null) {
    if (job.mode !== "visible") {
      throw new FailureError(declined("visible-needs-page"));
    }
    raw = { sh: frameHeight, sw: frameWidth, sx: 0, sy: 0 };
  } else if (job.mode === "visible") {
    const { dpr } = metrics;
    raw = {
      sh: metrics.viewportHeightCss * dpr,
      sw: metrics.viewportWidthCss * dpr,
      sx: contentOffsetXCssFor(metrics) * dpr,
      sy: 0,
    };
  } else {
    const { rect } = job;
    if (rect === undefined) {
      throw new FailureError(declined("visible-missing-rect"));
    }
    if (!(rect.width > 0 && rect.height > 0)) {
      throw new FailureError(declined("visible-empty-rect"));
    }
    const { dpr } = metrics;
    raw = {
      sh: rect.height * dpr,
      sw: rect.width * dpr,
      sx: (rect.x - metrics.scrollX + contentOffsetXCssFor(metrics)) * dpr,
      sy: (rect.y - metrics.scrollY) * dpr,
    };
  }

  const crop = clampCrop(raw, frameWidth, frameHeight);
  if (crop === null) {
    throw new FailureError(
      job.mode === "visible"
        ? declined("visible-empty-frame")
        : { kind: "nothing-captured" }
    );
  }
  return crop;
};

const runVisible = async (
  job: CaptureJob,
  ctx: EngineContext
): Promise<EncodedOutput> => {
  if (job.mode === "fullpage") {
    throw new FailureError(declined("visible-engine-fullpage"));
  }

  const page = ctx.page ?? null;
  if (page !== null) {
    await beginPageCapture(ctx, page, job.mode);
  }

  let metrics: EnginePageMetrics | null = null;
  if (page !== null) {
    metrics = await page.measurePage(ctx.captureId);
  } else if (job.mode !== "visible") {
    throw new FailureError(declined("visible-needs-page"));
  }
  if (job.mode !== "visible" && job.rect === undefined) {
    throw new FailureError(declined("visible-missing-rect"));
  }

  if (page !== null) {
    await page.hideForGrab(ctx.captureId);
  }
  const blob = await ctx.captureViewport(ctx.tabId, ctx.windowId, ctx.signal);
  ctx.onCommit?.();
  ctx.onCaptured?.();
  if (page !== null) {
    await page.showAfterGrab(ctx.captureId);
  }

  const frame = await ctx.pixels.decode(blob);
  let frameWidth: number;
  let frameHeight: number;
  try {
    frameWidth = frame.width;
    frameHeight = frame.height;
  } finally {
    frame.close();
  }

  const crop = resolveCrop(job, metrics, frameWidth, frameHeight);
  const plan = planOutput({
    action: ctx.action,
    encoders: ctx.capabilities.encoders,
    format: ctx.format,
    limits: ctx.capabilities.limits,
    rtl: metrics?.rtl === true,
    source: "single",
    widthDev: crop.sw,
  }) as SingleFramePlan;

  const encodePlan: EncodePlan = {
    mime: plan.mime,
    ...(plan.mime === "image/jpeg" ? { quality: DEFAULT_JPEG_QUALITY } : {}),
    ...(plan.label === undefined ? {} : { label: plan.label }),
  };
  const plannedCrop: CropRect =
    crop.sw <= plan.widthDev
      ? crop
      : {
          ...crop,
          sx: plan.cropFromRight ? crop.sx + crop.sw - plan.widthDev : crop.sx,
          sw: plan.widthDev,
        };

  ctx.onProgress({ phase: "encoding" });
  return await cropOne(blob, plannedCrop, encodePlan, ctx.pixels, ctx.scope);
};

export const visibleEngine: CaptureEngine = {
  id: "visible",
  run: runVisible,
};
