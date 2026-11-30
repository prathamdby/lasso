import { createEffect, Show } from "solid-js";

import { Badge } from "./badge";
import { Button } from "./button";
import { Chip } from "./chip";
import { Divider } from "./divider";
import { Icon } from "./icon";
import { PixelLoader } from "./pixel-loader";

export type CaptureHudState = "running" | "done" | "error";
export type CaptureHudMotion = "live" | "static" | "leaving";
export type CaptureHudErrorAction = "save" | "retry";

export interface CaptureHudProps {
  state: CaptureHudState;
  label: string;
  motion?: CaptureHudMotion;
  time?: string;
  dimensions?: string;
  errorExplanation?: string;
  errorAction?: CaptureHudErrorAction;
  saveLabel?: string;
  copyRetry?: boolean;
  onCancel?: () => void;
  onSave?: () => void;
  onRetry?: () => void;
  onCopyRetry?: () => void;
  onDismiss?: () => void;
  onHoverChange?: (hovered: boolean) => void;
}

const DEFAULT_MOTION: CaptureHudMotion = "live";
const DEFAULT_ERROR_ACTION: CaptureHudErrorAction = "save";
const DEFAULT_SAVE_LABEL = "Save PNG";

export const CaptureHud = (props: CaptureHudProps) => {
  let primaryAction: HTMLButtonElement | undefined;

  const motion = (): CaptureHudMotion => props.motion ?? DEFAULT_MOTION;
  const errorAction = (): CaptureHudErrorAction =>
    props.errorAction ?? DEFAULT_ERROR_ACTION;
  const isStatic = (): boolean => motion() === "static";
  const isRetry = (): boolean => errorAction() === "retry";

  const verbClass = (): string =>
    props.state === "running" && !isStatic()
      ? "v2-capture-hud__verb v2-capture-hud__verb--shimmer"
      : "v2-capture-hud__verb";

  const primaryLabel = (): string =>
    isRetry() ? "Try again" : (props.saveLabel ?? DEFAULT_SAVE_LABEL);

  const runPrimaryAction = (): void => {
    if (isRetry()) {
      props.onRetry?.();
      return;
    }
    props.onSave?.();
  };

  createEffect(() => {
    if (props.state === "error") {
      primaryAction?.focus();
    }
  });

  return (
    <div
      class="v2-capture-hud"
      data-chrome="solid"
      data-motion={motion()}
      data-state={props.state}
      onPointerEnter={() => {
        if (props.state === "done") {
          props.onHoverChange?.(true);
        }
      }}
      onPointerLeave={() => {
        if (props.state === "done") {
          props.onHoverChange?.(false);
        }
      }}
    >
      <span class="v2-capture-hud__loader">
        <span class="v2-capture-hud__loader-run">
          <PixelLoader
            motion={isStatic() ? "static" : "live"}
            variant="drive"
          />
        </span>
        <span class="v2-capture-hud__loader-done">
          <Badge motion="enter" tone="done" />
        </span>
        <span class="v2-capture-hud__loader-error">
          <Badge motion="enter" tone="error" />
        </span>
      </span>
      <output aria-atomic="true" aria-live="polite" class={verbClass()}>
        {props.label}
        <Show when={props.errorExplanation}>
          <span class="v2-sr-only">{props.errorExplanation}</span>
        </Show>
      </output>
      <span aria-hidden="true" class="v2-capture-hud__dot">
        ·
      </span>
      <Show when={props.time}>
        <span aria-hidden="true" class="v2-capture-hud__timer">
          {props.time}
        </span>
      </Show>
      <Show when={props.dimensions}>
        {(dimensions) => (
          <span class="v2-capture-hud__extra">
            <Chip label={dimensions()} shape="pill" tone="meta" />
          </span>
        )}
      </Show>
      <Show when={props.state === "running"}>
        <span class="v2-capture-hud__run-actions">
          <Divider />
          <Button
            label="Cancel"
            onClick={() => {
              props.onCancel?.();
            }}
            tone="quiet"
            trail={<Chip label="Esc" tone="ghost" />}
          />
        </span>
      </Show>
      <Show when={props.state === "error"}>
        <span class="v2-capture-hud__error-actions">
          <Divider />
          <Button
            label={primaryLabel()}
            onClick={runPrimaryAction}
            ref={(element) => {
              primaryAction = element;
            }}
            tone="primary"
            trail={isRetry() ? undefined : <Chip label="S" tone="inverse" />}
          />
          <Show when={props.copyRetry === true}>
            <Button
              label="Copy"
              onClick={() => {
                props.onCopyRetry?.();
              }}
              tone="ghost"
              trail={<Chip label="C" tone="ghost" />}
            />
          </Show>
          <Button
            icon={<Icon name="close" />}
            label="Dismiss"
            onClick={() => {
              props.onDismiss?.();
            }}
            tone="icon"
          />
        </span>
      </Show>
    </div>
  );
};
