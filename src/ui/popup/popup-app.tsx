/**
 * Popup composition root.
 *
 * `initialState` is already resolved by the popup entrypoint, so this view
 * never renders a provisional state and swaps: normal, restricted, the stored
 * format, and the real shortcut binding are correct at first paint. The only
 * deliberate delta from Doop frame 02/03 is V1: Group 2 has the Format row and
 * nothing else.
 */

import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import type { JSX } from "solid-js";

import type { RestrictedReason } from "../../platform/injector";
import type { ImageFormat } from "../../settings";
import {
  Button,
  CaptureHud,
  Chip,
  Logo,
  Notice,
  PopRow,
  Segmented,
  SettingRow,
} from "../components";
import type {
  CaptureHudErrorAction,
  CaptureHudState,
  IconName,
  NoticeTone,
  SegmentedOption,
} from "../components";
import { copy, formatShortcutChips } from "../copy";
import type {
  OverlayCaptureAction,
  OverlayCaptureMode,
} from "../state/overlay-model";

export type PopupMode = "normal" | "restricted";

export interface PopupInitialState {
  readonly mode: PopupMode;
  readonly restrictedReason?: RestrictedReason | undefined;
  readonly directCaptureAllowed?: boolean | undefined;
  readonly format: ImageFormat;
  readonly shortcut?: string | undefined;
  readonly suppressMotion?: boolean | undefined;
}

export interface PopupNotice {
  readonly tone: NoticeTone;
  readonly title: string;
  readonly body?: string | undefined;
}

export interface PopupCaptureView {
  readonly state: CaptureHudState;
  readonly label: string;
  readonly action?: OverlayCaptureAction | undefined;
  readonly time?: string | undefined;
  readonly dimensions?: string | undefined;
  readonly errorExplanation?: string | undefined;
  readonly errorAction?: CaptureHudErrorAction | undefined;
  readonly copyRetry?: boolean | undefined;
  /** Truncated or fallback-notice detail for a direct capture. */
  readonly notice?: PopupNotice | undefined;
}

export interface PopupAppProps {
  readonly initialState: PopupInitialState;
  readonly capture?: PopupCaptureView | undefined;
  readonly closing?: boolean | undefined;
  readonly onCaptureMode?: ((mode: OverlayCaptureMode) => void) | undefined;
  readonly onCaptureHoverChange?: ((hovered: boolean) => void) | undefined;
  readonly onFormatChange?: ((format: ImageFormat) => void) | undefined;
  readonly onSetShortcut?: (() => void) | undefined;
  readonly onOpenExtensionDetails?: (() => void) | undefined;
  readonly onDirectCapture?:
    | ((action: OverlayCaptureAction) => void)
    | undefined;
  readonly onCaptureCancel?: (() => void) | undefined;
  readonly onCaptureSave?: (() => void) | undefined;
  readonly onCaptureRetry?: (() => void) | undefined;
  readonly onCaptureCopyRetry?: (() => void) | undefined;
  readonly onCaptureDismiss?: (() => void) | undefined;
}

interface PopupModeRow {
  readonly icon: IconName;
  readonly label: string;
  readonly mode: OverlayCaptureMode;
}

const FORMAT_OPTIONS: readonly SegmentedOption<ImageFormat>[] = [
  { label: "PNG", value: "png" },
  { label: "JPEG", value: "jpeg" },
  { label: "WebP", value: "webp" },
];

const MODE_ROWS: readonly PopupModeRow[] = [
  { icon: "visible", label: copy.captureVisibleArea, mode: "visible" },
  { icon: "pick", label: copy.pickElement, mode: "element" },
  { icon: "freestyle", label: copy.drawFreestyle, mode: "freestyle" },
  { icon: "fullpage", label: copy.captureFullPage, mode: "fullpage" },
];

const DIRECT_ACTIONS_STYLE: JSX.CSSProperties = {
  "align-items": "flex-end",
  display: "inline-flex",
  "flex-direction": "column",
  gap: "2px",
};

const SHORTCUT_CHIPS_STYLE: JSX.CSSProperties = {
  display: "inline-flex",
  gap: "3px",
};

const CAPTURE_STAGE_STYLE: JSX.CSSProperties = {
  contain: "paint",
  "min-height": "112px",
  position: "relative",
};

const timePropsFor = (
  capture: PopupCaptureView
): { readonly time?: string } => {
  const { time } = capture;
  return time === undefined ? {} : { time };
};

export const PopupApp = (props: PopupAppProps) => {
  const [format, setFormat] = createSignal<ImageFormat>(
    props.initialState.format
  );
  const [firstFrame, setFirstFrame] = createSignal(true);
  let frameRequest = 0;

  onMount(() => {
    frameRequest = requestAnimationFrame(() => {
      setFirstFrame(false);
    });
  });

  onCleanup(() => {
    cancelAnimationFrame(frameRequest);
  });

  createEffect(
    on(
      () => props.initialState.format,
      (next) => {
        setFormat(next);
      },
      { defer: true }
    )
  );

  const shortcutChips = createMemo(() =>
    formatShortcutChips(props.initialState.shortcut)
  );

  const suppressMotion = (): boolean =>
    firstFrame() && (props.initialState.suppressMotion ?? true);

  const isNormal = (): boolean => props.initialState.mode === "normal";
  const isRestricted = (): boolean => props.initialState.mode === "restricted";
  const needsFileAccess = (): boolean =>
    props.initialState.restrictedReason === "file-needs-access";
  const allowsDirectCapture = (): boolean =>
    props.initialState.directCaptureAllowed === true;

  const shortcutLabel = (): string =>
    `Quick preview shortcut ${shortcutChips().join(" ")}`;

  const rootClass = (): string =>
    props.closing === true ? "v2-popup v2-popup--closing" : "v2-popup";

  const changeFormat = (next: ImageFormat): void => {
    setFormat(next);
    props.onFormatChange?.(next);
  };

  const openMode = (mode: OverlayCaptureMode): void => {
    props.onCaptureMode?.(mode);
  };

  const directCapture = (action: OverlayCaptureAction): void => {
    props.onDirectCapture?.(action);
  };

  return (
    <main class={rootClass()} data-mode={props.initialState.mode}>
      <header class="v2-popup__header">
        <span class="v2-popup__mark">
          <Logo size={18} />
          <span class="v2-popup__titles">
            <h1 class="v2-popup__title">Lasso</h1>
          </span>
        </span>
        <span class="v2-popup__shortcut">
          <Show
            fallback={
              <Button
                disabled={props.onSetShortcut === undefined}
                label={copy.setShortcut}
                onClick={() => {
                  props.onSetShortcut?.();
                }}
                tone="quiet"
              />
            }
            when={shortcutChips().length > 0}
          >
            <span aria-label={shortcutLabel()} style={SHORTCUT_CHIPS_STYLE}>
              <For each={shortcutChips()}>
                {(chip) => <Chip label={chip} tone="key" />}
              </For>
            </span>
          </Show>
        </span>
      </header>

      <div class="v2-popup__body">
        <Show when={isNormal()}>
          <section aria-label="Capture" class="v2-popup__group">
            <div class="v2-popup__rows">
              <For each={MODE_ROWS}>
                {(row) => (
                  <PopRow
                    icon={row.icon}
                    label={row.label}
                    onClick={() => {
                      openMode(row.mode);
                    }}
                  />
                )}
              </For>
            </div>
          </section>

          <section aria-label="Settings" class="v2-popup__group">
            <div class="v2-popup__format">
              <SettingRow
                control={
                  <Segmented
                    legend={copy.format}
                    name="popup-format"
                    onChange={changeFormat}
                    options={FORMAT_OPTIONS}
                    size="md"
                    suppressMotion={suppressMotion()}
                    value={format()}
                  />
                }
                label={copy.format}
              />
            </div>
          </section>
        </Show>

        <Show when={isRestricted()}>
          <Notice
            actions={
              needsFileAccess() || allowsDirectCapture() ? (
                <span style={DIRECT_ACTIONS_STYLE}>
                  <Show when={needsFileAccess()}>
                    <Button
                      disabled={props.onOpenExtensionDetails === undefined}
                      label={copy.allowFileAccess}
                      onClick={() => {
                        props.onOpenExtensionDetails?.();
                      }}
                      tone="primary"
                    />
                  </Show>
                  <Show when={allowsDirectCapture()}>
                    <Button
                      disabled={props.onDirectCapture === undefined}
                      label={copy.copyVisibleArea}
                      onClick={() => {
                        directCapture("copy");
                      }}
                      tone="primary"
                    />
                    <Button
                      disabled={props.onDirectCapture === undefined}
                      label={copy.saveVisibleArea}
                      onClick={() => {
                        directCapture("save");
                      }}
                      tone="quiet"
                    />
                  </Show>
                </span>
              ) : undefined
            }
            body={copy.restrictedBody}
            title={copy.restrictedTitle}
            tone="warning"
          />
        </Show>

        <Show when={props.capture}>
          {(capture) => (
            <>
              <div class="v2-popup__capture" style={CAPTURE_STAGE_STYLE}>
                <Show
                  when={
                    capture().state === "running" && capture().action === "copy"
                  }
                >
                  <p class="v2-popup__note">{copy.keepPopupOpen}</p>
                </Show>
                <CaptureHud
                  {...timePropsFor(capture())}
                  copyRetry={capture().copyRetry === true}
                  dimensions={capture().dimensions ?? ""}
                  errorAction={capture().errorAction ?? "save"}
                  errorExplanation={capture().errorExplanation ?? ""}
                  label={capture().label}
                  motion="live"
                  onCancel={() => {
                    props.onCaptureCancel?.();
                  }}
                  onCopyRetry={() => {
                    props.onCaptureCopyRetry?.();
                  }}
                  onDismiss={() => {
                    props.onCaptureDismiss?.();
                  }}
                  onHoverChange={(hovered) => {
                    props.onCaptureHoverChange?.(hovered);
                  }}
                  onRetry={() => {
                    props.onCaptureRetry?.();
                  }}
                  onSave={() => {
                    props.onCaptureSave?.();
                  }}
                  saveLabel={copy.savePng}
                  state={capture().state}
                />
              </div>
              <Show when={capture().notice}>
                {(notice) => (
                  <Notice
                    body={notice().body ?? ""}
                    title={notice().title}
                    tone={notice().tone}
                  />
                )}
              </Show>
            </>
          )}
        </Show>
      </div>
    </main>
  );
};
