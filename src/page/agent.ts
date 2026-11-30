/**
 * Page-side dispatch of background page operations.
 *
 * Every page op carries its `CaptureId` (I21). The agent keeps at most one
 * `PageCaptureScope`; `begin` retires the previous scope (restoring scroll,
 * root scroll styles, fixed elements, and capture hiding) before opening the
 * next one, and every other op is rejected as `stale` unless it names the
 * current capture. Lifecycle transitions are serialized, so a late restore
 * from run N can never land inside run N+1.
 *
 * The agent owns the orchestration only: metrics live in `page/metrics`,
 * inline-style writes in `page/style-ledger`, fixed-element treatment in
 * `page/fixed-elements`, and hide/show choreography in
 * `page/chrome-visibility`.
 */

import type { Scope } from "../core/scope";
import type { BackgroundLink } from "../protocol/channel";
import { ProtocolError } from "../protocol/envelope";
import type { CaptureId } from "../protocol/envelope";
import type {
  BeginCaptureOp,
  EndCaptureOp,
  HideForGrabOp,
  MeasureHudBandOp,
  MeasurePageOp,
  PageMetrics as PageMetricsPayload,
  PageOpRequest,
  PageOpResponse,
  PageOpResultByKind,
  PrepareFullPageOp,
  SaveViaAnchorOp,
  ScrollAndPinOp,
  ShowAfterGrabOp,
} from "../protocol/ops";
import type { ChromeVisibility } from "./chrome-visibility";
import type { Freezer } from "./fixed-elements";
import { createFreezer } from "./fixed-elements";
import type { PageMetrics, ScrollSettleOptions } from "./metrics";
import {
  neutralizeScrollStyles,
  pageMetrics,
  restoreScroll,
  scrollToSettled,
} from "./metrics";
import type { StyleLedger } from "./style-ledger";
import { createStyleLedger } from "./style-ledger";

export type PageOpsLink = Pick<BackgroundLink, "onDisconnect" | "onPageOp">;

export interface SaveViaAnchorRequest {
  readonly captureId: CaptureId;
  readonly filename: string;
  readonly mime: string;
  readonly signal: AbortSignal;
  readonly transferId: string;
}

/**
 * Wired by the overlay entrypoint with `triggerAnchorDownload` and
 * `createByteReceiver`. Keeping it injected leaves `protocol/bytes` out of
 * this module's imports (the byte channel has a fixed importer list, §8.7).
 */
export type SaveViaAnchorHandler = (
  request: SaveViaAnchorRequest
) => Promise<void> | void;

export interface PageAgentDeps {
  readonly chromeVisibility: ChromeVisibility;
  /** The Lasso host, excluded from the fixed-element walk by identity. */
  readonly host: Element | null;
  readonly onSaveViaAnchor: SaveViaAnchorHandler;
  /** Overlay root scope. Its close retires the active capture, not the reverse. */
  readonly overlayScope: Scope;
  readonly scrollOptions?: ScrollSettleOptions | undefined;
  readonly win?: Window | undefined;
}

export interface PageAgent {
  /**
   * §8.8: a port disconnect during `running` restores the page immediately
   * while the overlay scope (and its `Capture interrupted` HUD) stays mounted.
   */
  readonly abortActiveCapture: () => Promise<void>;
  readonly activeCaptureId: () => CaptureId | undefined;
}

interface ActiveCapture {
  readonly id: CaptureId;
  readonly ledger: StyleLedger;
  readonly scope: Scope;
  freezer: Freezer | undefined;
}

const STALE_MESSAGE = "Page op belongs to a stale capture";

const stalePageOp = (op: PageOpRequest): ProtocolError =>
  new ProtocolError(
    "stale",
    `${op.kind} for capture ${op.captureId}: ${STALE_MESSAGE}`
  );

const toPayloadMetrics = (metrics: PageMetrics): PageMetricsPayload => ({
  dpr: metrics.dpr,
  pageHeightCss: metrics.pageHeightCss,
  pageWidthCss: metrics.pageWidthCss,
  rtl: metrics.rtl,
  scrollX: metrics.scrollX,
  scrollY: metrics.scrollY,
  scrollbarWidthCss: metrics.scrollbarWidthCss,
  viewportHeightCss: metrics.viewportHeightCss,
  viewportWidthCss: metrics.viewportWidthCss,
});

export const servePageOps = (
  link: PageOpsLink,
  deps: PageAgentDeps
): PageAgent => {
  const win = deps.win ?? window;
  const doc = win.document;

  let capture: ActiveCapture | undefined;
  let lastEndedCaptureId: CaptureId | undefined;
  let lifecycle: Promise<unknown> = Promise.resolve();

  /**
   * Serializes `begin`/`end`/`abort` against each other. A task never starts
   * until the previous transition (including the previous scope's restore)
   * has settled, so opening N+1 cannot overlap N's disposers.
   */
  const serial = <Result>(
    task: () => Promise<Result> | Result
  ): Promise<Result> => {
    const next = lifecycle.then(() => task());
    lifecycle = next.catch(() => null);
    return next;
  };

  const requireActive = (op: PageOpRequest): ActiveCapture => {
    const active = capture;
    if (active === undefined || active.id !== op.captureId) {
      throw stalePageOp(op);
    }
    return active;
  };

  const beginCapture = (
    op: BeginCaptureOp
  ): Promise<PageOpResultByKind["beginCapture"]> =>
    serial(async () => {
      const previous = capture;
      capture = undefined;
      lastEndedCaptureId = undefined;

      if (previous !== undefined) {
        await previous.scope.close();
      }

      const scope = deps.overlayScope.child();
      const ledger = createStyleLedger(scope);
      deps.chromeVisibility.registerRestore(scope);
      capture = { freezer: undefined, id: op.captureId, ledger, scope };

      return { started: true };
    });

  const endCapture = (
    op: EndCaptureOp
  ): Promise<PageOpResultByKind["endCapture"]> =>
    serial(async () => {
      const active = capture;
      if (active === undefined || active.id !== op.captureId) {
        if (active === undefined && lastEndedCaptureId === op.captureId) {
          return { ended: true };
        }
        throw stalePageOp(op);
      }

      capture = undefined;
      lastEndedCaptureId = op.captureId;
      await active.scope.close();

      return { ended: true };
    });

  const abortActiveCapture = (): Promise<void> =>
    serial(async () => {
      const previous = capture;
      capture = undefined;
      lastEndedCaptureId = undefined;

      if (previous !== undefined) {
        await previous.scope.close();
      }
    });

  const measurePage = (
    op: MeasurePageOp
  ): PageOpResultByKind["measurePage"] => {
    requireActive(op);
    return toPayloadMetrics(pageMetrics(win));
  };

  const hideForGrab = (
    op: HideForGrabOp
  ): Promise<PageOpResultByKind["hideForGrab"]> => {
    const active = requireActive(op);
    return deps.chromeVisibility.hideForGrab(active.id, active.scope.signal);
  };

  const showAfterGrab = (
    op: ShowAfterGrabOp
  ): PageOpResultByKind["showAfterGrab"] => {
    const active = requireActive(op);
    return deps.chromeVisibility.showAfterGrab(active.id);
  };

  const prepareFullPage = async (
    op: PrepareFullPageOp
  ): Promise<PageOpResultByKind["prepareFullPage"]> => {
    const active = requireActive(op);

    if (active.freezer !== undefined) {
      return {
        hudBandDev: deps.chromeVisibility.hudBand(),
        metrics: toPayloadMetrics(pageMetrics(win)),
      };
    }

    // I13: the scroll position is captured before the first scroll and put
    // back by the capture scope, after D9 styles are neutralized.
    const metrics = pageMetrics(win);
    restoreScroll(active.scope, metrics.scrollX, metrics.scrollY, win);
    neutralizeScrollStyles(active.ledger, doc);

    // Freeze at the top so fixed headers resolve to an honest document
    // position. Pinning first at a scrolled offset hides every fixed element
    // and marks it handled, so the later grab at the top never restores it.
    await scrollToSettled(0, active.scope.signal, {
      ...deps.scrollOptions,
      win,
    });

    // A retire may have landed while the page was settling. Never pin into a
    // scope that has already restored (I21, I5).
    active.scope.signal.throwIfAborted();
    if (capture !== active) {
      throw stalePageOp(op);
    }

    const freezer = createFreezer({
      doc,
      exclude: deps.host,
      ledger: active.ledger,
      win,
    });
    freezer.pin();
    active.freezer = freezer;

    return {
      hudBandDev: deps.chromeVisibility.hudBand(),
      metrics: toPayloadMetrics(pageMetrics(win)),
    };
  };

  const scrollAndPin = async (
    op: ScrollAndPinOp
  ): Promise<PageOpResultByKind["scrollAndPin"]> => {
    const active = requireActive(op);
    const { freezer } = active;

    if (freezer === undefined) {
      throw new ProtocolError(
        "invalid",
        "scrollAndPin requires prepareFullPage first"
      );
    }

    const actualY = await scrollToSettled(op.targetY, active.scope.signal, {
      ...deps.scrollOptions,
      win,
    });

    // A retire may have landed while the page was settling. Never pin into a
    // scope that has already restored (I21, I5).
    active.scope.signal.throwIfAborted();
    if (capture !== active) {
      throw stalePageOp(op);
    }
    freezer.pin();

    const metrics = pageMetrics(win);
    return {
      actualY,
      hudBandDev: deps.chromeVisibility.hudBand(),
      pageHeightCss: metrics.pageHeightCss,
      viewportHeightCss: metrics.viewportHeightCss,
    };
  };

  const measureHudBand = (
    op: MeasureHudBandOp
  ): PageOpResultByKind["measureHudBand"] => {
    requireActive(op);
    return { hudBandDev: deps.chromeVisibility.hudBand() };
  };

  const saveViaAnchor = async (
    op: SaveViaAnchorOp
  ): Promise<PageOpResultByKind["saveViaAnchor"]> => {
    const active = requireActive(op);
    await deps.onSaveViaAnchor({
      captureId: active.id,
      filename: op.filename,
      mime: op.mime,
      signal: active.scope.signal,
      transferId: op.transferId,
    });
    return { saved: true };
  };

  const handleOp = async (op: PageOpRequest): Promise<PageOpResponse> => {
    switch (op.kind) {
      case "beginCapture": {
        return await beginCapture(op);
      }
      case "endCapture": {
        return await endCapture(op);
      }
      case "measurePage": {
        return measurePage(op);
      }
      case "hideForGrab": {
        return await hideForGrab(op);
      }
      case "showAfterGrab": {
        return showAfterGrab(op);
      }
      case "prepareFullPage": {
        return prepareFullPage(op);
      }
      case "scrollAndPin": {
        return await scrollAndPin(op);
      }
      case "measureHudBand": {
        return measureHudBand(op);
      }
      case "saveViaAnchor": {
        return await saveViaAnchor(op);
      }
      default: {
        throw new ProtocolError("invalid", "Unsupported page op");
      }
    }
  };

  const unsubscribePageOp = link.onPageOp(handleOp);
  const unsubscribeDisconnect = link.onDisconnect(() => {
    void abortActiveCapture();
  });

  deps.overlayScope.defer(unsubscribePageOp, { label: "page op listener" });
  deps.overlayScope.defer(unsubscribeDisconnect, {
    label: "page disconnect listener",
  });
  deps.overlayScope.defer(() => abortActiveCapture(), {
    label: "abort active page capture",
  });

  return {
    abortActiveCapture,
    activeCaptureId: () => capture?.id,
  };
};
