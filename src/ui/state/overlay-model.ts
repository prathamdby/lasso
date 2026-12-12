/**
 * Overlay state machine.
 *
 * The Solid store and the pick set are private. Callers see read accessors and
 * typed commands, so every phase change passes the legal-transition table and
 * no view can invent an illegal sequence. Full-page jobs keep the selection in
 * viewport space and only convert to document space when a capture starts, so
 * a resized crop follows the scroll offset of that capture (I11). A manual
 * resize clears the pick set and the outset (I9).
 */

import { batch, createSignal } from "solid-js";
import { createStore } from "solid-js/store";

import type { DocRect, Point, Size, ViewportRect } from "../../core/coords";
import { outset, toDoc, union, viewportRect } from "../../core/coords";
import type { Failure } from "../../core/failure";
import { recoveryFor } from "../../core/failure";
import type { ResizeHandle } from "../../core/geometry";
import { resizeRect } from "../../core/geometry";
import type { ModifierState, ResizePlatform } from "../../core/modifiers";
import { resizeIntent } from "../../core/modifiers";
import { MIN_SELECTION_PX, createPickSet } from "../../page/pick";
import type { ImageFormat, InsetPx } from "../../settings";
import { isImageFormat, isInsetPx } from "../../settings";

export const OVERLAY_PHASES = [
  "preview",
  "hover",
  "drawing",
  "locked",
  "resizing",
  "running",
  "done",
  "error",
  "closed",
] as const;

export type OverlayPhase = (typeof OVERLAY_PHASES)[number];

export const OVERLAY_CAPTURE_MODES = [
  "visible",
  "element",
  "freestyle",
  "fullpage",
] as const;

export type OverlayCaptureMode = (typeof OVERLAY_CAPTURE_MODES)[number];

export const OVERLAY_CAPTURE_ACTIONS = ["copy", "save"] as const;

export type OverlayCaptureAction = (typeof OVERLAY_CAPTURE_ACTIONS)[number];

export type OverlayOpenMode =
  | "preview"
  | "pick"
  | "freestyle"
  | "visible"
  | "fullpage";

/** Delivery facts the HUD needs after a capture succeeds (I15/I20). */
export interface DoneOutcome {
  readonly action: OverlayCaptureAction;
  readonly mime: string;
  readonly parts: number;
  readonly widthDev: number;
  readonly heightDev: number;
  readonly fallbackNotice?: string;
  readonly truncated?: boolean;
  readonly truncationReason?: string;
}

export const OVERLAY_PROGRESS_PHASES = [
  "capturing",
  "stitching",
  "encoding",
  "delivering",
] as const;

export type OverlayProgressPhase = (typeof OVERLAY_PROGRESS_PHASES)[number];

export interface OverlayProgress {
  readonly phase: OverlayProgressPhase;
  readonly done?: number;
  readonly total?: number;
}

/** A capture's geometry, frozen when the run starts. */
export interface OverlayJob {
  readonly mode: OverlayCaptureMode;
  readonly skipCrop: boolean;
  readonly rect?: DocRect;
}

export interface OverlayContextUpdate {
  readonly viewport?: Size;
  readonly scroll?: Point;
}

export interface OverlayFailureOptions {
  readonly recoverable?: boolean;
  readonly canRetryCopy?: boolean;
}

export interface OverlayModelOptions {
  readonly insetPx?: InsetPx;
  readonly format?: ImageFormat;
  readonly platform?: ResizePlatform;
  readonly onInsetChange?: (insetPx: InsetPx) => void;
  readonly onFormatChange?: (format: ImageFormat) => void;
}

const LEGAL_TRANSITIONS: Readonly<
  Record<OverlayPhase, ReadonlySet<OverlayPhase>>
> = {
  preview: new Set(["hover", "drawing", "locked", "running", "closed"]),
  hover: new Set(["preview", "hover", "drawing", "locked", "closed"]),
  drawing: new Set(["locked", "preview", "hover", "closed"]),
  locked: new Set(["locked", "resizing", "running", "preview", "closed"]),
  resizing: new Set(["locked", "closed"]),
  running: new Set(["done", "error", "closed"]),
  done: new Set(["closed", "preview"]),
  error: new Set(["running", "done", "closed", "preview"]),
  closed: new Set(),
};

const CHROME_PHASES: ReadonlySet<OverlayPhase> = new Set<OverlayPhase>([
  "preview",
  "hover",
  "drawing",
  "locked",
  "resizing",
]);

export const canTransition = (from: OverlayPhase, to: OverlayPhase): boolean =>
  LEGAL_TRANSITIONS[from].has(to);

interface ResizeSession {
  readonly handle: ResizeHandle;
  readonly startRect: ViewportRect;
}

interface OverlayState {
  phase: OverlayPhase;
  mode: OverlayCaptureMode;
  baseRect: ViewportRect | null;
  hoverRect: ViewportRect | null;
  hoverTarget: Element | null;
  memberPreview: ViewportRect | null;
  viewport: Size;
  scroll: Point;
  resized: boolean;
  insetPx: InsetPx;
  format: ImageFormat;
  lastJob: OverlayJob | null;
  action: OverlayCaptureAction | null;
  progress: OverlayProgress | null;
  doneOutcome: DoneOutcome | null;
  previewGeneration: number;
  failure: Failure | null;
  recoverable: boolean;
  canRetryCopy: boolean;
  resize: ResizeSession | null;
}

export interface OverlayModel {
  readonly phase: () => OverlayPhase;
  readonly mode: () => OverlayCaptureMode;
  readonly rect: () => ViewportRect | null;
  readonly frameRect: () => ViewportRect | null;
  readonly baseRect: () => ViewportRect | null;
  readonly hoverRect: () => ViewportRect | null;
  readonly hoverTarget: () => Element | null;
  readonly viewport: () => Size;
  readonly scroll: () => Point;
  readonly insetPx: () => InsetPx;
  readonly format: () => ImageFormat;
  readonly resized: () => boolean;
  readonly fillsViewport: () => boolean;
  readonly pickCount: () => number;
  readonly pickMembers: () => readonly Element[];
  readonly job: (scroll?: Point) => OverlayJob | null;
  readonly lastJob: () => OverlayJob | null;
  readonly action: () => OverlayCaptureAction | null;
  readonly progressInfo: () => OverlayProgress | null;
  readonly doneOutcome: () => DoneOutcome | undefined;
  readonly previewGeneration: () => number;
  readonly failure: () => Failure | null;
  readonly recoverable: () => boolean;
  readonly canRetryCopy: () => boolean;
  readonly resizeHandle: () => ResizeHandle | null;
  readonly renderOverlayChrome: () => boolean;

  readonly hover: (
    rect: ViewportRect | null,
    target?: Element | null
  ) => boolean;
  readonly beginDraw: (
    rect: ViewportRect,
    context?: OverlayContextUpdate
  ) => boolean;
  readonly updateDraw: (rect: ViewportRect) => boolean;
  readonly lockDrawing: (context?: OverlayContextUpdate) => boolean;
  readonly selectVisible: (context?: OverlayContextUpdate) => boolean;
  readonly selectFullPage: (context?: OverlayContextUpdate) => boolean;
  readonly selectElement: (
    element: Element,
    rect: ViewportRect,
    context?: OverlayContextUpdate
  ) => boolean;
  readonly selectFreestyle: (
    rect: ViewportRect,
    context?: OverlayContextUpdate
  ) => boolean;
  readonly addMember: (element: Element, rect?: ViewportRect) => boolean;
  readonly previewMember: (rect: ViewportRect | null) => boolean;
  readonly applyInset: (insetPx: InsetPx) => boolean;
  readonly setFormat: (format: ImageFormat) => boolean;
  readonly beginResize: (
    handle: ResizeHandle,
    context?: OverlayContextUpdate
  ) => boolean;
  readonly updateResize: (
    dx: number,
    dy: number,
    modifiers: ModifierState
  ) => boolean;
  readonly endResize: () => boolean;
  readonly beginCapture: (
    action: OverlayCaptureAction,
    context?: OverlayContextUpdate
  ) => boolean;
  readonly progress: (update: OverlayProgress) => boolean;
  readonly finish: (outcome?: DoneOutcome) => boolean;
  readonly fail: (failure: Failure, options?: OverlayFailureOptions) => boolean;
  readonly retry: () => boolean;
  readonly saveRecovered: () => boolean;
  readonly copyRecovered: () => boolean;
  readonly dismiss: () => boolean;
  readonly reopenPreview: () => boolean;
  readonly openInMode: (
    mode: OverlayOpenMode,
    context?: OverlayContextUpdate
  ) => boolean;
}

const fullViewportRect = (viewport: Size): ViewportRect =>
  viewportRect(0, 0, viewport.width, viewport.height);

const unionOrExtra = (
  current: ViewportRect | null,
  extra: ViewportRect
): ViewportRect => (current === null ? extra : union([current, extra]));

const rectsEqual = (left: ViewportRect, right: ViewportRect): boolean =>
  left.x === right.x &&
  left.y === right.y &&
  left.width === right.width &&
  left.height === right.height;

const defaultRecoverable = (failure: Failure): boolean => {
  const recovery = recoveryFor(failure);
  return recovery === "save-png" || recovery === "copy-and-save";
};

export const createOverlayModel = (
  options: OverlayModelOptions = {}
): OverlayModel => {
  const platform: ResizePlatform = options.platform ?? "linux";
  const [state, setState] = createStore<OverlayState>({
    phase: "preview",
    mode: "visible",
    baseRect: null,
    hoverRect: null,
    hoverTarget: null,
    memberPreview: null,
    viewport: { width: 0, height: 0 },
    scroll: { x: 0, y: 0 },
    resized: false,
    insetPx: options.insetPx ?? 0,
    format: options.format ?? "png",
    lastJob: null,
    action: null,
    progress: null,
    doneOutcome: null,
    previewGeneration: 0,
    failure: null,
    recoverable: false,
    canRetryCopy: false,
    resize: null,
  });

  const picks = createPickSet();
  const [picksVersion, setPicksVersion] = createSignal(0);

  const applyContext = (context?: OverlayContextUpdate): void => {
    if (context?.viewport !== undefined) {
      setState("viewport", context.viewport);
    }
    if (context?.scroll !== undefined) {
      setState("scroll", context.scroll);
    }
  };

  const viewportFor = (context?: OverlayContextUpdate): Size =>
    context?.viewport ?? state.viewport;

  const clearPicks = (): void => {
    picks.clear();
    setPicksVersion((version) => version + 1);
  };

  const rememberInset = (next: InsetPx): void => {
    if (state.insetPx === next) {
      return;
    }
    setState("insetPx", next);
    options.onInsetChange?.(next);
  };

  const paintRect = (base: ViewportRect): ViewportRect => {
    if (state.mode !== "element" || state.insetPx === 0) {
      // Outset is a picker control. Freestyle, visible, and full-page toolbars
      // do not expose it, so a remembered value never crops those captures.
      return base;
    }
    return outset(base, state.insetPx, state.viewport, MIN_SELECTION_PX);
  };

  const selectionRect = (): ViewportRect | null => {
    const base = state.baseRect;
    return base === null ? null : paintRect(base);
  };

  const isViewportMode = (): boolean =>
    state.mode === "visible" || state.mode === "fullpage";

  const fillsViewport = (): boolean =>
    isViewportMode() && state.baseRect !== null && !state.resized;

  const clearMemberPreview = (): void => {
    if (state.memberPreview !== null) {
      setState("memberPreview", null);
    }
  };

  // Shift-hover paints the union the box would grow to. Capture, resize, and
  // the toolbar keep reading the committed selection.
  const frameRect = (): ViewportRect | null => {
    const base = state.baseRect;
    if (base === null) {
      return null;
    }
    const extra = state.memberPreview;
    if (
      extra === null ||
      state.phase !== "locked" ||
      state.mode !== "element"
    ) {
      return paintRect(base);
    }
    return paintRect(union([base, extra]));
  };

  const buildJob = (scroll: Point): OverlayJob | null => {
    if (state.phase === "closed") {
      return null;
    }

    if (state.mode === "fullpage" && !state.resized) {
      return { mode: "fullpage", skipCrop: true };
    }

    const current = selectionRect();
    const rect =
      current ??
      (state.mode === "visible" ? fullViewportRect(state.viewport) : null);
    if (rect === null) {
      return null;
    }

    return {
      mode:
        state.mode === "visible" && state.resized ? "freestyle" : state.mode,
      skipCrop: false,
      rect: toDoc(rect, scroll),
    };
  };

  const selectRect = (
    mode: OverlayCaptureMode,
    rect: ViewportRect,
    context: OverlayContextUpdate | undefined,
    members: readonly Element[]
  ): boolean => {
    if (!canTransition(state.phase, "locked")) {
      return false;
    }

    batch(() => {
      applyContext(context);
      clearPicks();
      for (const member of members) {
        picks.add(member);
      }
      setState({
        mode,
        baseRect: rect,
        hoverRect: null,
        hoverTarget: null,
        memberPreview: null,
        resized: false,
        resize: null,
      });
      setState("phase", "locked");
    });
    return true;
  };

  const hover = (
    rect: ViewportRect | null,
    target: Element | null = null
  ): boolean => {
    if (state.mode === "freestyle" && rect !== null) {
      return false;
    }
    if (state.phase === "preview") {
      if (rect === null) {
        return true;
      }
      // The shortcut menu is visible mode. Pointer travel toward its buttons
      // must not enter element picking. Hover-pick starts after Pick element.
      if (state.mode !== "element") {
        return false;
      }
      batch(() => {
        setState({ hoverRect: rect, hoverTarget: target });
        setState("phase", "hover");
      });
      return true;
    }

    if (state.phase === "hover") {
      if (rect === null) {
        batch(() => {
          setState({ hoverRect: null, hoverTarget: null });
          setState("phase", "preview");
        });
        return true;
      }
      setState({ hoverRect: rect, hoverTarget: target });
      return true;
    }

    if (state.phase === "drawing") {
      if (rect !== null) {
        return false;
      }
      batch(() => {
        setState({ hoverRect: null, hoverTarget: null });
        setState("phase", "hover");
      });
      return true;
    }

    return false;
  };

  const beginDraw = (
    rect: ViewportRect,
    context?: OverlayContextUpdate
  ): boolean => {
    if (!canTransition(state.phase, "drawing")) {
      return false;
    }

    batch(() => {
      applyContext(context);
      clearPicks();
      setState({
        mode: "freestyle",
        baseRect: rect,
        hoverRect: null,
        hoverTarget: null,
        memberPreview: null,
        resized: false,
        resize: null,
      });
      setState("phase", "drawing");
    });
    return true;
  };

  const updateDraw = (rect: ViewportRect): boolean => {
    if (state.phase !== "drawing") {
      return false;
    }
    setState("baseRect", rect);
    return true;
  };

  const lockDrawing = (context?: OverlayContextUpdate): boolean => {
    if (state.phase !== "drawing" || state.baseRect === null) {
      return false;
    }
    if (!canTransition(state.phase, "locked")) {
      return false;
    }

    batch(() => {
      applyContext(context);
      setState({
        mode: "freestyle",
        memberPreview: null,
        resized: false,
        resize: null,
      });
      setState("phase", "locked");
    });
    return true;
  };

  const selectVisible = (context?: OverlayContextUpdate): boolean => {
    const viewport = viewportFor(context);
    return selectRect("visible", fullViewportRect(viewport), context, []);
  };

  const selectFullPage = (context?: OverlayContextUpdate): boolean => {
    const viewport = viewportFor(context);
    return selectRect("fullpage", fullViewportRect(viewport), context, []);
  };

  const selectElement = (
    element: Element,
    rect: ViewportRect,
    context?: OverlayContextUpdate
  ): boolean => selectRect("element", rect, context, [element]);

  const selectFreestyle = (
    rect: ViewportRect,
    context?: OverlayContextUpdate
  ): boolean => selectRect("freestyle", rect, context, []);

  const addMember = (element: Element, rect?: ViewportRect): boolean => {
    if (state.phase !== "locked" || !canTransition(state.phase, "locked")) {
      return false;
    }
    if (picks.has(element)) {
      clearMemberPreview();
      return true;
    }

    batch(() => {
      picks.add(element);
      setPicksVersion((version) => version + 1);
      setState("mode", "element");
      clearMemberPreview();
      if (rect !== undefined) {
        setState("baseRect", unionOrExtra(state.baseRect, rect));
      }
    });
    return true;
  };

  const previewMember = (rect: ViewportRect | null): boolean => {
    if (
      state.phase !== "locked" ||
      state.mode !== "element" ||
      state.baseRect === null
    ) {
      clearMemberPreview();
      return false;
    }
    if (rect === null) {
      clearMemberPreview();
      return true;
    }
    if (state.memberPreview !== null && rectsEqual(state.memberPreview, rect)) {
      return true;
    }
    setState("memberPreview", rect);
    return true;
  };

  const applyInset = (insetPx: InsetPx): boolean => {
    if (!isInsetPx(insetPx)) {
      return false;
    }
    rememberInset(insetPx);
    return true;
  };

  const setFormat = (format: ImageFormat): boolean => {
    if (!isImageFormat(format)) {
      return false;
    }
    if (state.format === format) {
      return true;
    }
    setState("format", format);
    options.onFormatChange?.(format);
    return true;
  };

  const beginResize = (
    handle: ResizeHandle,
    context?: OverlayContextUpdate
  ): boolean => {
    if (state.baseRect === null || !canTransition(state.phase, "resizing")) {
      return false;
    }

    batch(() => {
      applyContext(context);
      clearMemberPreview();
      const current = selectionRect();
      if (current === null) {
        return;
      }
      clearPicks();
      rememberInset(0);
      setState({
        baseRect: current,
        // Solid merges moves into baseRect in place. Keep pointer-down geometry separate.
        resize: { handle, startRect: { ...current } },
      });
      setState("phase", "resizing");
    });
    return true;
  };

  const updateResize = (
    dx: number,
    dy: number,
    modifiers: ModifierState
  ): boolean => {
    if (state.phase !== "resizing" || state.resize === null) {
      return false;
    }

    const session = state.resize;
    batch(() => {
      clearPicks();
      rememberInset(0);
      const intent = resizeIntent(modifiers, platform);
      const next = resizeRect(session.startRect, session.handle, dx, dy, {
        minSize: MIN_SELECTION_PX,
        centered: intent.centered,
        preserveAspect: intent.preserveAspect,
        bounds: state.viewport,
      });
      const rect = viewportRect(next.x, next.y, next.width, next.height);
      const resized = isViewportMode()
        ? !rectsEqual(rect, fullViewportRect(state.viewport))
        : state.resized || !rectsEqual(rect, session.startRect);
      setState({ baseRect: rect, resized });
    });
    return true;
  };

  const endResize = (): boolean => {
    if (state.phase !== "resizing" || !canTransition(state.phase, "locked")) {
      return false;
    }

    batch(() => {
      setState("resize", null);
      setState("phase", "locked");
    });
    return true;
  };

  const beginCapture = (
    action: OverlayCaptureAction,
    context?: OverlayContextUpdate
  ): boolean => {
    if (!canTransition(state.phase, "running")) {
      return false;
    }

    let started = false;
    batch(() => {
      applyContext(context);
      if (state.baseRect === null && state.mode === "visible") {
        setState("baseRect", fullViewportRect(state.viewport));
      }
      const job = buildJob(state.scroll);
      if (job === null) {
        return;
      }
      clearMemberPreview();
      setState({
        lastJob: job,
        action,
        progress: { phase: "capturing" },
        doneOutcome: null,
        failure: null,
        recoverable: false,
        canRetryCopy: false,
        resize: null,
      });
      setState("phase", "running");
      started = true;
    });
    return started;
  };

  const finish = (outcome?: DoneOutcome): boolean => {
    if (!canTransition(state.phase, "done")) {
      return false;
    }
    batch(() => {
      setState({
        progress: null,
        doneOutcome: outcome ?? null,
        failure: null,
        recoverable: false,
        canRetryCopy: false,
        resize: null,
      });
      setState("phase", "done");
    });
    return true;
  };

  const fail = (
    failure: Failure,
    failureOptions: OverlayFailureOptions = {}
  ): boolean => {
    if (state.phase !== "running") {
      return false;
    }
    batch(() => {
      setState({
        failure,
        recoverable: failureOptions.recoverable ?? defaultRecoverable(failure),
        canRetryCopy: failureOptions.canRetryCopy ?? false,
        progress: null,
        resize: null,
      });
      setState("phase", "error");
    });
    return true;
  };

  const retry = (): boolean => {
    if (
      state.phase !== "error" ||
      state.lastJob === null ||
      state.recoverable
    ) {
      return false;
    }

    batch(() => {
      setState({
        progress: { phase: "capturing" },
        doneOutcome: null,
        failure: null,
        recoverable: false,
        canRetryCopy: false,
        resize: null,
      });
      setState("phase", "running");
    });
    return true;
  };

  const saveRecovered = (): boolean => {
    if (
      state.phase !== "error" ||
      !state.recoverable ||
      state.lastJob === null
    ) {
      return false;
    }

    batch(() => {
      setState({
        action: "save",
        progress: { phase: "delivering" },
        doneOutcome: null,
        failure: null,
        recoverable: false,
        canRetryCopy: false,
        resize: null,
      });
      setState("phase", "running");
    });
    return true;
  };

  const copyRecovered = (): boolean => {
    if (
      state.phase !== "error" ||
      !state.canRetryCopy ||
      state.lastJob === null
    ) {
      return false;
    }

    batch(() => {
      setState({
        action: "copy",
        progress: { phase: "delivering" },
        doneOutcome: null,
        failure: null,
        recoverable: false,
        canRetryCopy: false,
        resize: null,
      });
      setState("phase", "running");
    });
    return true;
  };

  const dismiss = (): boolean => {
    if (!canTransition(state.phase, "closed")) {
      return false;
    }
    batch(() => {
      clearPicks();
      setState({
        baseRect: null,
        hoverRect: null,
        hoverTarget: null,
        memberPreview: null,
        lastJob: null,
        action: null,
        progress: null,
        doneOutcome: null,
        failure: null,
        recoverable: false,
        canRetryCopy: false,
        resize: null,
      });
      setState("phase", "closed");
    });
    return true;
  };

  const reopenPreview = (): boolean => {
    if (state.phase === "running" || state.phase === "closed") {
      return false;
    }

    if (state.phase === "resizing" && !endResize()) {
      return false;
    }
    if (state.phase !== "preview" && !canTransition(state.phase, "preview")) {
      return false;
    }

    batch(() => {
      clearPicks();
      setState({
        phase: "preview",
        mode: "visible",
        baseRect: null,
        hoverRect: null,
        hoverTarget: null,
        memberPreview: null,
        resized: false,
        lastJob: null,
        action: null,
        progress: null,
        doneOutcome: null,
        failure: null,
        recoverable: false,
        canRetryCopy: false,
        resize: null,
      });
      setState("previewGeneration", (generation) => generation + 1);
    });
    return true;
  };

  /*
   * Entry point for popup mode launches. `preview` is the plain quick preview;
   * `pick` and `freestyle` arm the matching view. Visible and full page lock
   * the full-viewport selection so its toolbar can Copy or Save.
   */
  const openInMode = (
    mode: OverlayOpenMode,
    context?: OverlayContextUpdate
  ): boolean => {
    if (!reopenPreview()) {
      return false;
    }
    applyContext(context);
    if (mode === "pick") {
      setState("mode", "element");
      return true;
    }
    if (mode === "freestyle") {
      setState("mode", "freestyle");
      return true;
    }
    if (mode === "visible") {
      return selectVisible(context);
    }
    if (mode === "fullpage") {
      return selectFullPage(context);
    }
    return true;
  };

  const job = (scroll: Point = state.scroll): OverlayJob | null =>
    buildJob(scroll);

  return {
    phase: () => state.phase,
    mode: () => state.mode,
    rect: selectionRect,
    frameRect,
    baseRect: () => state.baseRect,
    hoverRect: () => state.hoverRect,
    hoverTarget: () => state.hoverTarget,
    viewport: () => state.viewport,
    scroll: () => state.scroll,
    insetPx: () => state.insetPx,
    format: () => state.format,
    resized: () => state.resized,
    fillsViewport,
    pickCount: () => {
      picksVersion();
      return picks.count();
    },
    pickMembers: () => {
      picksVersion();
      return picks.elements();
    },
    job,
    lastJob: () => state.lastJob,
    action: () => state.action,
    progressInfo: () => state.progress,
    doneOutcome: () => state.doneOutcome ?? undefined,
    previewGeneration: () => state.previewGeneration,
    failure: () => state.failure,
    recoverable: () => state.recoverable,
    canRetryCopy: () => state.canRetryCopy,
    resizeHandle: () => state.resize?.handle ?? null,
    renderOverlayChrome: () => CHROME_PHASES.has(state.phase),

    hover,
    beginDraw,
    updateDraw,
    lockDrawing,
    selectVisible,
    selectFullPage,
    selectElement,
    selectFreestyle,
    addMember,
    previewMember,
    applyInset,
    setFormat,
    beginResize,
    updateResize,
    endResize,
    beginCapture,
    progress: (update) => {
      if (state.phase !== "running") {
        return false;
      }
      setState({ progress: update });
      return true;
    },
    finish,
    fail,
    retry,
    saveRecovered,
    copyRecovered,
    dismiss,
    reopenPreview,
    openInMode,
  };
};
