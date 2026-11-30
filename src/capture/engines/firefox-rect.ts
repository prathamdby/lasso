import { planRectChunks } from "../../core/coverage";
import { FailureError, declined } from "../../core/failure";
import { iterate } from "../../core/steps";
import type { StepOutcome } from "../../core/steps";
import { createCompositor } from "../../image/compositor";
import type { EncodedOutput } from "../../image/encode";
import type { DecodedFrame } from "../../platform/pixels";
import type { CaptureJob } from "../../protocol/ops";
import { fullPageCompositorPlan, maxRowsForPlan } from "./stitch";
import { beginPageCapture, resolveFullPageGeometry } from "./types";
import type { CaptureEngine, EngineContext, EnginePageMetrics } from "./types";

/*
 * Firefox full page in one pass: `captureVisibleTab({ rect })` renders each
 * chunk off-viewport without scrolling. The renderer cannot reset scroll, so
 * the engine scrolls to 0 once and freezes fixed/sticky elements there.
 *
 * The host must stay hidden for the whole render loop (V3): a visible overlay
 * would be drawn into the snapshots. Chunk progress goes to the toolbar badge;
 * the HUD returns at `Encoding…`.
 *
 * Every chunk is decoded and size-checked before it is drawn (I6). A 1x1
 * image is Firefox's restricted-document placeholder, not content. Before the
 * first committed chunk a bad image declines the engine so the selector can
 * fall back to stitching; afterwards it is a hard failure (§8.4).
 */

const INVALID_CHUNK = "firefox-rect-invalid";

/** Checks every decoded chunk before it is drawn; a 1x1 image is a placeholder. */
const validateChunk = (
  frame: DecodedFrame,
  expectedWidth: number,
  expectedHeight: number,
  committed: boolean
): void => {
  const placeholder = frame.width === 1 && frame.height === 1;
  const tooNarrow = frame.width < expectedWidth;
  const widthOff = Math.abs(frame.width - expectedWidth) > 1;
  const heightOff = Math.abs(frame.height - expectedHeight) > 1;
  if (!(placeholder || tooNarrow || widthOff || heightOff)) {
    return;
  }

  const { height, width } = frame;
  frame.close();
  if (!committed) {
    throw new FailureError(declined(INVALID_CHUNK));
  }

  const widthInvalid = tooNarrow || widthOff;
  let actual = height;
  let expected = expectedHeight;
  if (widthInvalid) {
    actual = width;
    expected = expectedWidth;
  }
  if (placeholder) {
    actual = 1;
    expected = expectedHeight;
  }
  throw new FailureError({ actual, expected, kind: "zoom-changed" });
};

export const firefoxRectEngine: CaptureEngine = {
  id: "firefox-rect",
  run: async (job: CaptureJob, ctx: EngineContext): Promise<EncodedOutput> => {
    if (job.mode !== "fullpage") {
      throw new FailureError(declined("firefox-rect-not-fullpage"));
    }
    const { page } = ctx;
    if (page === undefined) {
      throw new FailureError(declined("firefox-rect-needs-page"));
    }

    await beginPageCapture(ctx, page, "fullpage");
    const prepared = await page.prepareFullPage(ctx.captureId);
    const first = await page.scrollAndPin(ctx.captureId, 0);
    const metrics: EnginePageMetrics = {
      ...prepared.metrics,
      pageHeightCss: Math.max(
        prepared.metrics.pageHeightCss,
        first.pageHeightCss
      ),
      viewportHeightCss: first.viewportHeightCss,
    };
    const geometry = resolveFullPageGeometry(metrics, job);
    const plan = fullPageCompositorPlan(
      ctx.action,
      ctx.format,
      ctx.capabilities,
      metrics,
      geometry
    );
    const maxRows = maxRowsForPlan(plan);
    const maxChunkDevicePx = Math.max(
      1,
      Math.min(
        ctx.capabilities.limits.maxRectChunkDevicePx,
        plan.kind === "png-stream" ? plan.bandRows : plan.partRows
      )
    );
    const chunkPlan = planRectChunks({
      dpr: metrics.dpr,
      maxChunkDevicePx,
      maxDeviceRows: maxRows,
      pageHeightCss: metrics.pageHeightCss,
      ...(geometry.cropCss === null ? {} : { cropCss: geometry.cropCss }),
    });
    const { chunks } = chunkPlan;
    if (chunks.length === 0) {
      throw new FailureError({ kind: "nothing-captured" });
    }

    const compositor = createCompositor(plan, ctx.pixels, ctx.scope);
    const total = chunks.length;
    let committed = false;
    let rowCapHit = false;

    await page.hideForGrab(ctx.captureId);

    const runChunk = async (
      index: number,
      signal: AbortSignal
    ): Promise<StepOutcome<number, undefined>> => {
      const chunk = chunks[index];
      if (chunk === undefined) {
        return { done: true, value: undefined };
      }
      signal.throwIfAborted();

      const expectedHeight = Math.round(chunk.height * metrics.dpr);
      const blob = await ctx.captureDocumentRect(
        ctx.tabId,
        ctx.windowId,
        {
          height: chunk.height,
          width: geometry.widthCss,
          x: geometry.sourceOffsetXCss,
          y: chunk.y,
        },
        { height: expectedHeight, width: geometry.widthDev },
        signal
      );

      let frame: DecodedFrame;
      try {
        frame = await ctx.pixels.decode(blob);
      } catch (error) {
        throw new FailureError(
          committed
            ? { cause: error, kind: "unknown" }
            : declined(INVALID_CHUNK)
        );
      }

      validateChunk(frame, geometry.widthDev, expectedHeight, committed);

      if (!committed) {
        committed = true;
        ctx.onCommit?.();
      }

      const crop = geometry.cropCss;
      const chunkTop = Math.round(chunk.y * geometry.dpr);
      const cropTop = crop === null ? 0 : Math.round(crop.top * geometry.dpr);
      const cropBottom =
        crop === null
          ? Number.POSITIVE_INFINITY
          : Math.round((crop.top + crop.height) * geometry.dpr);
      const sourceStart = Math.max(0, cropTop - chunkTop);
      const visibleRows = Math.max(
        0,
        Math.min(frame.height, cropBottom - chunkTop) - sourceStart
      );
      const destStart = compositor.rowsWritten();
      const rows = Math.min(visibleRows, Math.max(0, maxRows - destStart));
      if (rows < visibleRows) {
        rowCapHit = true;
      }
      if (rows <= 0) {
        frame.close();
      } else {
        await compositor.write(
          frame,
          {
            destEnd: destStart + rows,
            destStart,
            srcEnd: sourceStart + rows,
            srcStart: sourceStart,
          },
          0
        );
      }

      ctx.actionStatus?.progress(ctx.tabId, index + 1, total);
      return { done: false, next: index + 1 };
    };

    await iterate(0, runChunk, ctx.signal);

    if (compositor.rowsWritten() === 0) {
      throw new FailureError({ kind: "nothing-captured" });
    }

    await page.showAfterGrab(ctx.captureId);
    ctx.actionStatus?.clear(ctx.tabId);
    ctx.onProgress({ phase: "encoding" });
    const output = await compositor.finish();
    const truncated =
      chunkPlan.truncated || rowCapHit || output.truncated === true;
    if (!truncated) {
      return output;
    }
    const reason =
      output.truncationReason ??
      (chunkPlan.truncated || rowCapHit ? "row-cap" : null);
    return {
      ...output,
      truncated: true,
      ...(reason === null ? {} : { truncationReason: reason }),
    };
  },
};
