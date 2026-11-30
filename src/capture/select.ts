import { FailureError, declined, isFallbackAllowed } from "../core/failure";
import { iterate } from "../core/steps";
import type { Capabilities } from "../platform/capabilities";
import type { CaptureJob } from "../protocol/ops";
import { firefoxRectEngine } from "./engines/firefox-rect";
import { stitchEngine } from "./engines/stitch";
import type { CaptureEngine, EngineContext } from "./engines/types";
import { visibleEngine } from "./engines/visible";

/*
 * Engine choice and fallback policy.
 *
 * Chromium is stitch-only: there is no debugger engine to select (L1). Firefox
 * tries its one-pass rect renderer first and falls back to stitching only when
 * the rect engine declines before its commit point. Once an engine has
 * committed, a failure belongs to the capture, not to the next engine (§5).
 *
 * Imports stay static so the MV3 module service worker has no dynamic chunks.
 * `CAN_USE_FIREFOX_RECT` is build-time constant, so Chrome and Safari
 * tree-shake `firefox-rect.ts` entirely.
 */

const SINGLE_ENGINES: readonly CaptureEngine[] = [visibleEngine];
const STITCH_ONLY: readonly CaptureEngine[] = [stitchEngine];
const CAN_USE_FIREFOX_RECT =
  import.meta.env.MODE === "test" || import.meta.env.BROWSER === "firefox";
const FIREFOX_FULL_PAGE: readonly CaptureEngine[] = CAN_USE_FIREFOX_RECT
  ? [firefoxRectEngine, stitchEngine]
  : STITCH_ONLY;

export const enginesFor = (
  job: CaptureJob,
  caps: Capabilities
): readonly CaptureEngine[] => {
  if (job.mode !== "fullpage") {
    return SINGLE_ENGINES;
  }
  return caps.rectCapture ? FIREFOX_FULL_PAGE : STITCH_ONLY;
};

type EngineOutput = Awaited<ReturnType<CaptureEngine["run"]>>;

type AttemptResult =
  | { readonly ok: true; readonly output: EngineOutput }
  | { readonly ok: false; readonly error: unknown };

/**
 * Runs one engine in its own child scope. Closing the attempt scope before the
 * next engine is what makes a decline safe: the page's `endCapture` restores
 * scroll, styles, fixed elements, and hiding before another strategy starts.
 */
const attempt = async (
  engine: CaptureEngine,
  job: CaptureJob,
  ctx: EngineContext,
  onCommit: () => void
): Promise<AttemptResult> => {
  const attemptScope = ctx.scope.child();
  try {
    const output = await engine.run(job, {
      ...ctx,
      onCommit,
      scope: attemptScope,
    });
    return { ok: true, output };
  } catch (error) {
    return { error, ok: false };
  } finally {
    await attemptScope.close();
  }
};

/**
 * Runs engines in order. A failure is retried on the next engine only when it
 * is a fallback-allowed decline, the current engine has not committed, and
 * another engine exists. Anything else propagates unchanged.
 */
export const runWithFallback = async (
  engines: readonly CaptureEngine[],
  job: CaptureJob,
  ctx: EngineContext
): Promise<EngineOutput> => {
  let committed = false;
  const markCommit = (): void => {
    committed = true;
    ctx.onCommit?.();
  };

  return await iterate<number, EngineOutput>(
    0,
    async (index, signal) => {
      signal.throwIfAborted();
      const engine = engines[index];
      if (engine === undefined) {
        throw new FailureError(declined("no-engine-available"));
      }

      const result = await attempt(engine, job, ctx, markCommit);
      if (result.ok) {
        return { done: true, value: result.output };
      }

      const failure =
        result.error instanceof FailureError ? result.error.failure : undefined;
      if (
        failure !== undefined &&
        isFallbackAllowed(failure) &&
        !committed &&
        index + 1 < engines.length
      ) {
        return { done: false, next: index + 1 };
      }
      throw result.error instanceof Error
        ? result.error
        : new Error("Capture engine failed", { cause: result.error });
    },
    ctx.signal
  );
};
