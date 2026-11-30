import { nextGrab, recordGrab, startStitch } from "../../core/coverage";
import type { CoverageDone, StitchState } from "../../core/coverage";
import { FailureError, declined } from "../../core/failure";
import { MAX_OUTPUT_DEVICE_ROWS, planOutput } from "../../core/output-plan";
import type {
  CanvasLimits,
  EncoderSupport,
  OutputAction,
  OutputFormat,
} from "../../core/output-plan";
import { iterate } from "../../core/steps";
import type { StepOutcome } from "../../core/steps";
import { createCompositor } from "../../image/compositor";
import type { CompositorPlan } from "../../image/compositor";
import type { EncodedOutput } from "../../image/encode";
import type { CaptureJob } from "../../protocol/ops";
import { beginPageCapture, resolveFullPageGeometry } from "./types";
import type { CaptureEngine, EngineContext, EngineProgress } from "./types";

/*
 * Chromium full page: scroll, pin fixed elements after every scroll (I5), and
 * stitch the rows coverage asks for. The HUD stays visible after the shutter
 * grab; rows under its measured band are never written (I17), and the final
 * bottom rows always come from a hidden grab (§8.3).
 *
 * Every exit path restores the page through the scope's `endCapture` disposer
 * (I13): scroll, root scroll styles, fixed elements, and capture hiding.
 */

/** Turns a full-page engine's measurements into the one plan it may execute. */
export const fullPageCompositorPlan = (
  action: OutputAction,
  format: OutputFormat,
  capabilities: {
    readonly encoders: EncoderSupport;
    readonly limits: CanvasLimits;
  },
  metrics: {
    readonly dpr: number;
    readonly pageHeightCss: number;
    readonly rtl: boolean;
    readonly viewportHeightCss: number;
  },
  geometry: { readonly widthCss: number; readonly widthDev: number }
): CompositorPlan => {
  const plan = planOutput({
    action,
    dpr: metrics.dpr,
    encoders: capabilities.encoders,
    format,
    limits: capabilities.limits,
    measuredHeightCss: metrics.pageHeightCss,
    rtl: metrics.rtl,
    source: "fullpage",
    viewportHeightCss: metrics.viewportHeightCss,
    widthCss: geometry.widthCss,
    widthDev: geometry.widthDev,
  });
  if (plan.kind === "single") {
    throw new Error("stitch: single-frame plan");
  }
  return plan;
};

export const maxRowsForPlan = (plan: CompositorPlan): number =>
  plan.kind === "png-stream" ? plan.maxDeviceRows : MAX_OUTPUT_DEVICE_ROWS;

export const stitchEngine: CaptureEngine = {
  id: "stitch",
  run: async (job: CaptureJob, ctx: EngineContext): Promise<EncodedOutput> => {
    if (job.mode !== "fullpage") {
      throw new FailureError(declined("stitch-not-fullpage"));
    }
    const { page } = ctx;
    if (page === undefined) {
      throw new FailureError(declined("stitch-needs-page"));
    }

    await beginPageCapture(ctx, page, "fullpage");
    const prepared = await page.prepareFullPage(ctx.captureId);
    const geometry = resolveFullPageGeometry(prepared.metrics, job);
    const plan = fullPageCompositorPlan(
      ctx.action,
      ctx.format,
      ctx.capabilities,
      prepared.metrics,
      geometry
    );

    let latest: EngineProgress = { phase: "stitching" };
    const report = (state: StitchState): void => {
      const bottom = Math.min(
        Math.round(state.pageHeightCss * state.dpr),
        state.cropCss === null
          ? Number.POSITIVE_INFINITY
          : Math.round((state.cropCss.top + state.cropCss.height) * state.dpr),
        state.maxDeviceRows
      );
      latest = {
        done: state.lastWrittenDeviceRow,
        phase: "stitching",
        total: Math.max(state.lastWrittenDeviceRow, bottom),
      };
      ctx.onProgress(latest);
    };
    const compositor = createCompositor(plan, ctx.pixels, ctx.scope, {
      onProgress: () => {
        ctx.onProgress(latest);
      },
    });
    const initial = startStitch({
      dpr: prepared.metrics.dpr,
      ...(geometry.cropCss === null ? {} : { cropCss: geometry.cropCss }),
      hudBandDeviceRows: prepared.hudBandDev,
      maxDeviceRows: maxRowsForPlan(plan),
      pageHeightCss: prepared.metrics.pageHeightCss,
      viewportHeightCss: prepared.metrics.viewportHeightCss,
    });

    let announced = false;
    const announce = (): void => {
      if (!announced) {
        announced = true;
        ctx.onCommit?.();
        ctx.onCaptured?.();
      }
    };

    const runGrab = async (
      state: StitchState
    ): Promise<StepOutcome<StitchState, CoverageDone>> => {
      const request = nextGrab(state);
      if (request.kind === "done") {
        return { done: true, value: request };
      }

      ctx.signal.throwIfAborted();
      const settled = await page.scrollAndPin(ctx.captureId, request.targetCss);
      ctx.signal.throwIfAborted();

      let { hudBandDev } = settled;
      if (request.hidden) {
        const ack = await page.hideForGrab(ctx.captureId);
        hudBandDev = Math.max(hudBandDev, ack.hudBandDev);
      }

      // On a failed grab the run scope's endCapture restores the shutter;
      // showing here could mask the capture's own error.
      const blob = await ctx.captureViewport(
        ctx.tabId,
        ctx.windowId,
        ctx.signal
      );
      announce();
      if (request.hidden) {
        await page.showAfterGrab(ctx.captureId);
      }

      const frame = await ctx.pixels.decode(blob);
      let handedOff = false;
      try {
        ctx.signal.throwIfAborted();
        const expectedFrame = state.viewportHeightCss * state.dpr;
        if (Math.abs(frame.height - expectedFrame) > 1) {
          throw new FailureError({
            actual: frame.height,
            expected: Math.round(expectedFrame),
            kind: "zoom-changed",
          });
        }
        if (geometry.sourceOffsetXDev + geometry.widthDev > frame.width) {
          throw new FailureError({
            actual: frame.width,
            expected: geometry.sourceOffsetXDev + geometry.widthDev,
            kind: "zoom-changed",
          });
        }

        const recorded = recordGrab(state, {
          compositorFull: compositor.full(),
          frameHeightDeviceRows: frame.height,
          hudBandDeviceRows: hudBandDev,
          pageHeightCss: settled.pageHeightCss,
          scrollYCss: settled.actualY,
        });
        if (recorded.write !== undefined) {
          handedOff = true;
          await compositor.write(
            frame,
            recorded.write,
            geometry.sourceOffsetXDev
          );
        }
        report(recorded.state);
        return { done: false, next: recorded.state };
      } finally {
        if (!handedOff) {
          frame.close();
        }
      }
    };

    const done = await iterate<StitchState, CoverageDone>(
      initial,
      runGrab,
      ctx.signal
    );

    if (done.status === "failed" && done.failure !== null) {
      const { failure } = done;
      throw new FailureError(
        failure.kind === "zoom-changed"
          ? {
              actual: failure.actualDeviceRows,
              expected: failure.expectedDeviceRows,
              kind: "zoom-changed",
            }
          : { kind: "nothing-captured" }
      );
    }

    // Keep later band flushes in `finish()` from flipping the phase back.
    latest = { phase: "encoding" };
    ctx.onProgress(latest);
    const output = await compositor.finish();
    if (done.status !== "truncated" && output.truncated !== true) {
      return output;
    }
    const reason =
      done.status === "truncated" ? done.reason : output.truncationReason;
    return {
      ...output,
      truncated: true,
      ...(reason === null || reason === undefined
        ? {}
        : { truncationReason: reason }),
    };
  },
};
