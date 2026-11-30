import { Show } from "solid-js";

import { PixelLoader } from "./pixel-loader";
import type { PixelLoaderMotion, PixelLoaderVariant } from "./pixel-loader";

export interface LoadingStateProps {
  label: string;
  time?: string;
  variant?: PixelLoaderVariant;
  motion?: PixelLoaderMotion;
}

const DEFAULT_VARIANT: PixelLoaderVariant = "drive";
const DEFAULT_MOTION: PixelLoaderMotion = "live";

export const LoadingState = (props: LoadingStateProps) => {
  const variant = (): PixelLoaderVariant => props.variant ?? DEFAULT_VARIANT;
  const motion = (): PixelLoaderMotion => props.motion ?? DEFAULT_MOTION;
  const verbClass = (): string =>
    motion() === "live"
      ? "v2-loading-state__verb v2-loading-state__verb--shimmer"
      : "v2-loading-state__verb";

  return (
    <span class="v2-loading-state" data-motion={motion()}>
      <span class="v2-loading-state__loader">
        <PixelLoader motion={motion()} variant={variant()} />
      </span>
      <output aria-atomic="true" aria-live="polite" class={verbClass()}>
        {props.label}
      </output>
      <Show when={props.time}>
        <span aria-hidden="true" class="v2-loading-state__timer">
          {props.time}
        </span>
      </Show>
    </span>
  );
};
