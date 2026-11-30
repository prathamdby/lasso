/**
 * Overlay composition root.
 *
 * Chrome (preview, picker, freestyle, toolbar, notices) exists only while the
 * model says so. A running capture renders exactly one bottom-docked HUD; the
 * same HUD element then morphs through done or error in place. The timer is
 * owned here because the HUD is a pure view.
 */

import {
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  Show,
} from "solid-js";

import type { ImageFormat, InsetPx } from "../../settings";
import { CaptureHud, Notice } from "../components";
import type {
  CaptureHudErrorAction,
  CaptureHudState,
  NoticeTone,
} from "../components";
import { causeLabel, copy, formatDimensions, savedLabel } from "../copy";
import type {
  OverlayCaptureAction,
  OverlayModel,
} from "../state/overlay-model";
import { Freestyle } from "./freestyle";
import { LockedToolbar } from "./locked-toolbar";
import { Picker } from "./picker";
import { QuickPreview } from "./quick-preview";

export interface OverlayNotice {
  readonly tone: NoticeTone;
  readonly title: string;
  readonly body?: string | undefined;
}

export interface OverlayAppProps {
  readonly model: OverlayModel;
  readonly notice?: OverlayNotice | undefined;
  readonly onCapture?: ((action: OverlayCaptureAction) => void) | undefined;
  readonly onCancel?: (() => void) | undefined;
  readonly onSaveRecovered?: (() => void) | undefined;
  readonly onCopyRecovered?: (() => void) | undefined;
  readonly onDismiss?: (() => void) | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
  readonly onInsetChange?: ((insetPx: InsetPx) => void) | undefined;
}

const HUD_TICK_MS = 100;
const DONE_HOLD_MS = 2400;
const HUD_EXIT_MS = 150;

const MIME_BY_FORMAT: Readonly<Record<ImageFormat, string>> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

interface HudView {
  readonly state: CaptureHudState;
  readonly label: string;
  readonly time: string | undefined;
  readonly dimensions: string;
  readonly errorExplanation: string;
  readonly errorAction: CaptureHudErrorAction;
  readonly copyRetry: boolean;
}

const formatElapsed = (milliseconds: number): string =>
  `${(Math.max(0, milliseconds) / 1000).toFixed(1)}s`;

export const OverlayApp = (props: OverlayAppProps) => {
  const [elapsedMs, setElapsedMs] = createSignal(0);
  const [hudLeaving, setHudLeaving] = createSignal(false);
  const [quickHidden, setQuickHidden] = createSignal(false);

  let runningStartedAt = 0;
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let doneTimer: ReturnType<typeof setTimeout> | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let doneRemainingMs = DONE_HOLD_MS;
  let doneDeadlineMs = 0;
  let doneHovered = false;
  let hudDock: HTMLDivElement | undefined;
  let lastInsetPx: InsetPx | undefined;

  const clearTick = (): void => {
    if (tickTimer !== undefined) {
      clearInterval(tickTimer);
      tickTimer = undefined;
    }
  };

  const clearDoneTimer = (): void => {
    if (doneTimer !== undefined) {
      clearTimeout(doneTimer);
      doneTimer = undefined;
    }
  };

  const clearExitTimer = (): void => {
    if (exitTimer !== undefined) {
      clearTimeout(exitTimer);
      exitTimer = undefined;
    }
  };

  const finishDoneExit = (): void => {
    clearExitTimer();
    if (props.model.phase() !== "done") {
      return;
    }
    props.model.dismiss();
    props.onDismiss?.();
  };

  const scheduleDoneExit = (): void => {
    clearDoneTimer();
    if (doneHovered) {
      return;
    }

    doneDeadlineMs = performance.now() + doneRemainingMs;
    doneTimer = setTimeout(() => {
      doneTimer = undefined;
      if (doneHovered || props.model.phase() !== "done") {
        return;
      }
      setHudLeaving(true);
      exitTimer = setTimeout(finishDoneExit, HUD_EXIT_MS);
    }, doneRemainingMs);
  };

  const pauseDoneExit = (): void => {
    if (doneTimer === undefined) {
      return;
    }
    doneRemainingMs = Math.max(0, doneDeadlineMs - performance.now());
    clearDoneTimer();
  };

  const handleHudHover = (hovered: boolean): void => {
    doneHovered = hovered;
    if (hovered) {
      pauseDoneExit();
      return;
    }
    if (props.model.phase() === "done" && !hudLeaving()) {
      scheduleDoneExit();
    }
  };

  createEffect(() => {
    const phase = props.model.phase();
    if (phase === "running") {
      runningStartedAt = performance.now();
      setElapsedMs(0);
      clearTick();
      tickTimer = setInterval(() => {
        setElapsedMs(performance.now() - runningStartedAt);
      }, HUD_TICK_MS);
      return;
    }
    clearTick();
  });

  createEffect(() => {
    if (props.model.phase() !== "done") {
      clearDoneTimer();
      clearExitTimer();
      setHudLeaving(false);
      return;
    }
    setHudLeaving(false);
    doneRemainingMs = DONE_HOLD_MS;
    doneHovered = hudDock?.matches(":hover") === true;
    if (doneHovered) {
      return;
    }
    scheduleDoneExit();
  });

  createEffect(() => {
    if (props.model.phase() !== "preview") {
      setQuickHidden(false);
    }
  });

  // Reopening preview always restores the quick capsule, even when the model
  // was already in the preview phase when the shortcut fired.
  createEffect(
    on(
      () => props.model.previewGeneration(),
      () => {
        setQuickHidden(false);
      }
    )
  );

  createEffect(() => {
    const next = props.model.insetPx();
    if (lastInsetPx === undefined) {
      lastInsetPx = next;
      return;
    }
    if (next === lastInsetPx) {
      return;
    }
    lastInsetPx = next;
    props.onInsetChange?.(next);
  });

  onCleanup(() => {
    clearTick();
    clearDoneTimer();
    clearExitTimer();
  });

  const hudVisible = (): boolean => {
    const phase = props.model.phase();
    return phase === "running" || phase === "done" || phase === "error";
  };

  const tagHudElement = (): void => {
    // The host measures the HUD band by its data attribute; tag the real HUD
    // element (not this zero-size dock) as soon as it exists.
    if (hudDock === undefined) {
      return;
    }
    for (const hud of hudDock.querySelectorAll<HTMLElement>(
      ".v2-capture-hud"
    )) {
      hud.dataset.lassoHud = "";
    }
  };

  const tagHudDock = (element: HTMLDivElement): void => {
    hudDock = element;
    tagHudElement();
  };

  createEffect(() => {
    if (!hudVisible()) {
      return;
    }
    tagHudElement();
  });

  const failureCause = () => {
    const failure = props.model.failure();
    return causeLabel(failure ?? { kind: "unknown" });
  };

  const jobDimensions = (): string => {
    const outcome = props.model.doneOutcome();
    if (outcome !== undefined) {
      return formatDimensions(outcome.widthDev, outcome.heightDev);
    }
    const job = props.model.lastJob();
    if (job === null || job.rect === undefined) {
      return "";
    }
    return formatDimensions(job.rect.width, job.rect.height);
  };

  const doneBaseLabel = (): string => {
    const outcome = props.model.doneOutcome();
    if ((outcome?.action ?? props.model.action()) === "copy") {
      return "Copied to clipboard";
    }
    return savedLabel(
      outcome?.mime ?? MIME_BY_FORMAT[props.model.format()],
      outcome?.parts ?? 1,
      outcome?.fallbackNotice
    );
  };

  const runningLabel = (): string => {
    const progress = props.model.progressInfo();
    if (progress === null) {
      return copy.capturing;
    }

    switch (progress.phase) {
      case "capturing": {
        return copy.capturing;
      }
      case "stitching": {
        if (progress.done === undefined || progress.total === undefined) {
          return copy.capturing;
        }
        return copy.stitching(progress.done, progress.total);
      }
      case "encoding": {
        return copy.encoding;
      }
      case "delivering": {
        return props.model.action() === "copy" ? copy.copying : copy.saving;
      }
      default: {
        return copy.capturing;
      }
    }
  };

  const hudView = createMemo<HudView>(() => {
    const phase = props.model.phase();

    if (phase === "error") {
      const cause = failureCause();
      // A retained lease is always recovered with Save PNG. Showing Try again
      // there would render a dead primary button, because retry() refuses to
      // run while the encoded output is held.
      const canRetry = !props.model.recoverable();
      return {
        state: "error",
        label: cause.headline,
        time: undefined,
        dimensions: "",
        errorExplanation: cause.explanation,
        errorAction:
          canRetry && cause.primaryAction === "try-again" ? "retry" : "save",
        copyRetry: props.model.canRetryCopy(),
      };
    }

    if (phase === "done") {
      return {
        state: "done",
        label: doneBaseLabel(),
        time: formatElapsed(elapsedMs()),
        dimensions: jobDimensions(),
        errorExplanation: "",
        errorAction: "save",
        copyRetry: false,
      };
    }

    return {
      state: "running",
      label: runningLabel(),
      time: formatElapsed(elapsedMs()),
      dimensions: "",
      errorExplanation: "",
      errorAction: "save",
      copyRetry: false,
    };
  });

  const hudTimeProps = (): { readonly time?: string } => {
    const { time } = hudView();
    return time === undefined ? {} : { time };
  };

  const startCapture = (action: OverlayCaptureAction): void => {
    if (!props.model.beginCapture(action)) {
      return;
    }
    props.onCapture?.(action);
  };

  const captureVisible = (): void => {
    if (!props.model.selectVisible()) {
      return;
    }
    startCapture("copy");
  };

  const captureFullPage = (): void => {
    if (!props.model.selectFullPage()) {
      return;
    }
    startCapture("copy");
  };

  const closeOverlay = (): void => {
    props.model.dismiss();
    props.onClose?.();
  };

  const changeInset = (insetPx: InsetPx): void => {
    props.model.applyInset(insetPx);
  };

  const cancelCapture = (): void => {
    props.onCancel?.();
    props.model.dismiss();
  };

  const saveRecovered = (): void => {
    if (props.model.saveRecovered()) {
      props.onSaveRecovered?.();
    }
  };

  const retryCapture = (): void => {
    if (props.model.retry()) {
      props.onRetry?.();
    }
  };

  const copyRecovered = (): void => {
    if (props.model.copyRecovered()) {
      props.onCopyRecovered?.();
    }
  };

  const dismissHud = (): void => {
    props.model.dismiss();
    props.onDismiss?.();
  };

  const activeNotice = (): OverlayNotice | undefined => {
    const outcome = props.model.doneOutcome();
    if (outcome?.truncated === true) {
      return {
        tone: "warning",
        title: copy.capturedPartialPage,
        body: outcome.truncationReason,
      };
    }
    return props.notice;
  };

  const showsToolbar = (): boolean => {
    const phase = props.model.phase();
    return (
      (phase === "locked" || phase === "resizing") &&
      props.model.rect() !== null
    );
  };

  return (
    <div
      class="v2-overlay"
      data-mode={props.model.mode()}
      data-phase={props.model.phase()}
    >
      <Show when={props.model.renderOverlayChrome()}>
        <Show
          when={
            props.model.phase() === "preview" &&
            props.model.mode() === "visible" &&
            !quickHidden()
          }
        >
          <QuickPreview
            onCapture={(mode) => {
              if (mode === "visible") {
                captureVisible();
                return;
              }
              captureFullPage();
            }}
            onClose={closeOverlay}
            onDraw={() => {
              setQuickHidden(true);
              props.model.openInMode("freestyle");
            }}
            onPick={() => {
              setQuickHidden(true);
              props.model.openInMode("pick");
            }}
          />
        </Show>

        <Picker model={props.model} />
        <Freestyle model={props.model} />

        <Show when={showsToolbar()}>
          <LockedToolbar
            model={props.model}
            onClose={closeOverlay}
            onCopy={() => {
              startCapture("copy");
            }}
            onInsetChange={changeInset}
            onSave={() => {
              startCapture("save");
            }}
          />
        </Show>
      </Show>

      <Show when={hudVisible()}>
        <div ref={tagHudDock}>
          <CaptureHud
            {...hudTimeProps()}
            copyRetry={hudView().copyRetry}
            dimensions={hudView().dimensions}
            errorAction={hudView().errorAction}
            errorExplanation={hudView().errorExplanation}
            label={hudView().label}
            motion={hudLeaving() ? "leaving" : "live"}
            onCancel={cancelCapture}
            onCopyRetry={copyRecovered}
            onDismiss={dismissHud}
            onHoverChange={handleHudHover}
            onRetry={retryCapture}
            onSave={saveRecovered}
            saveLabel={copy.savePng}
            state={hudView().state}
          />
        </div>
      </Show>

      <Show
        when={props.model.phase() === "running" ? undefined : activeNotice()}
      >
        {(notice) => (
          <div class="v2-notice--dock">
            <Notice
              body={notice().body ?? ""}
              title={notice().title}
              tone={notice().tone}
            />
          </div>
        )}
      </Show>
    </div>
  );
};
