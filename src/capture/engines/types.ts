import type { CssCrop } from "../../core/coverage";
import type { OutputFormat } from "../../core/output-plan";
import type { Scope } from "../../core/scope";
import type { EncodedOutput } from "../../image/encode";
import type { ActionStatus } from "../../platform/action-status";
import type { Capabilities } from "../../platform/capabilities";
import type { PixelBackend } from "../../platform/pixels";
import type { CaptureRect, PixelSize } from "../../platform/tab-capture";
import type { CaptureId } from "../../protocol/envelope";
import type {
  CaptureAction,
  CaptureJob,
  CaptureMode,
  PageMetrics,
  ProgressPhase,
} from "../../protocol/ops";

/*
 * The narrow contract between the engine selector and one capture strategy.
 *
 * An engine owns only its processing order: scroll, pin, hide, grab, write.
 * The page session is optional because a visible-area capture also runs on a
 * restricted page with no overlay (§8.9); the full-page engines require it.
 *
 * `onCommit` is the point of no return. Once an engine has reported it, the
 * selector may not fall back to another engine (§5, §8.4).
 */

export type EngineId = "visible" | "stitch" | "firefox-rect";

export type ImageFormat = OutputFormat;

export interface EngineProgress {
  readonly phase: ProgressPhase;
  readonly done?: number;
  readonly total?: number;
}

/**
 * Page measurements as the engines consume them. The page side knows the RTL
 * scrollbar offset; carrying it here keeps the D10 width math in the stitch and
 * one-pass engines instead of re-deriving it from scrollbar width. The field is
 * optional because a protocol metrics payload may omit it; when absent the
 * engines derive the same value from `rtl` and `scrollbarWidthCss`.
 */
export interface EnginePageMetrics extends PageMetrics {
  readonly contentOffsetXCss?: number;
}

export const contentOffsetXCssFor = (metrics: EnginePageMetrics): number =>
  metrics.contentOffsetXCss ?? (metrics.rtl ? metrics.scrollbarWidthCss : 0);

export interface EngineFullPagePreparation {
  readonly metrics: EnginePageMetrics;
  readonly hudBandDev: number;
}

export interface EngineHideResult {
  readonly hidden: true;
  readonly hudBandDev: number;
}

export interface EngineScrollResult {
  readonly actualY: number;
  readonly pageHeightCss: number;
  readonly viewportHeightCss: number;
  readonly hudBandDev: number;
}

/**
 * One capture generation on the page. Every op carries its `CaptureId` (I21);
 * the page ignores anything addressed to an older generation. The adapter
 * binds these calls to the session and the page agent.
 */
export interface EnginePageSession {
  readonly beginCapture: (
    captureId: CaptureId,
    mode: CaptureMode
  ) => Promise<{ readonly started: true }>;
  readonly endCapture: (
    captureId: CaptureId
  ) => Promise<{ readonly ended: true }>;
  readonly hideForGrab: (captureId: CaptureId) => Promise<EngineHideResult>;
  readonly showAfterGrab: (
    captureId: CaptureId
  ) => Promise<{ readonly shown: true }>;
  readonly prepareFullPage: (
    captureId: CaptureId
  ) => Promise<EngineFullPagePreparation>;
  readonly scrollAndPin: (
    captureId: CaptureId,
    targetY: number
  ) => Promise<EngineScrollResult>;
  readonly measurePage: (captureId: CaptureId) => Promise<EnginePageMetrics>;
}

export interface EngineContext {
  readonly captureId: CaptureId;
  readonly tabId: number;
  readonly windowId: number;
  readonly scope: Scope;
  readonly signal: AbortSignal;
  readonly capabilities: Capabilities;
  readonly pixels: PixelBackend;
  readonly page?: EnginePageSession;
  readonly captureViewport: (
    tabId: number,
    windowId: number,
    signal: AbortSignal
  ) => Promise<Blob>;
  readonly captureDocumentRect: (
    tabId: number,
    windowId: number,
    rect: CaptureRect,
    expectedSize: PixelSize,
    signal: AbortSignal
  ) => Promise<Blob>;
  readonly onProgress: (progress: EngineProgress) => void;
  readonly onCaptured?: () => void;
  readonly onCommit?: () => void;
  readonly actionStatus?: ActionStatus;
  readonly format: ImageFormat;
  readonly action: CaptureAction;
}

export interface CaptureEngine {
  readonly id: EngineId;
  readonly run: (job: CaptureJob, ctx: EngineContext) => Promise<EncodedOutput>;
}

/** Width and crop decisions shared by the two full-page engines (D10, I11). */
export interface FullPageOutputGeometry {
  readonly dpr: number;
  readonly widthDev: number;
  readonly widthCss: number;
  readonly sourceOffsetXDev: number;
  readonly sourceOffsetXCss: number;
  readonly cropCss: CssCrop | null;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(value, max));

/**
 * The output is the layout viewport (never the scrollbar column), offset for a
 * left-side RTL scrollbar. A user resize narrows and shifts the same space.
 * The frame's visual width is the layout width plus the scrollbar, so the
 * planned window always fits inside a viewport grab.
 */
export const resolveFullPageGeometry = (
  metrics: EnginePageMetrics,
  job: CaptureJob
): FullPageOutputGeometry => {
  const { dpr } = metrics;
  const offsetDev = Math.round(contentOffsetXCssFor(metrics) * dpr);
  const visualWidthDev = Math.max(
    1,
    Math.round((metrics.viewportWidthCss + metrics.scrollbarWidthCss) * dpr)
  );
  const { rect } = job;
  const requestedWidthDev =
    rect === undefined ? metrics.viewportWidthCss * dpr : rect.width * dpr;
  const requestedStartDev =
    rect === undefined ? offsetDev : offsetDev + Math.round(rect.x * dpr);
  const sourceOffsetXDev = clamp(requestedStartDev, 0, visualWidthDev - 1);
  const widthDev = Math.max(
    1,
    Math.min(Math.round(requestedWidthDev), visualWidthDev - sourceOffsetXDev)
  );

  return {
    cropCss: rect === undefined ? null : { top: rect.y, height: rect.height },
    dpr,
    sourceOffsetXCss: sourceOffsetXDev / dpr,
    sourceOffsetXDev,
    widthCss: widthDev / dpr,
    widthDev,
  };
};

/**
 * Opens one page capture generation and guarantees `endCapture` on every exit
 * path (I13). The disposer is cross-context: it talks to the page, where a
 * missing document cannot be allowed to hang the remaining cleanup.
 */
export const beginPageCapture = async (
  ctx: EngineContext,
  page: EnginePageSession,
  mode: CaptureMode
): Promise<void> => {
  ctx.signal.throwIfAborted();
  await page.beginCapture(ctx.captureId, mode);
  ctx.scope.defer(
    async () => {
      await page.endCapture(ctx.captureId);
    },
    { crossContext: true, label: "page endCapture" }
  );
};
