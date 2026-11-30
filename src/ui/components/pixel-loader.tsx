import { For } from "solid-js";
import type { JSX } from "solid-js";

export type PixelLoaderVariant = "drive" | "dots" | "orbit";
export type PixelLoaderMotion = "live" | "static";

export interface PixelLoaderProps {
  variant?: PixelLoaderVariant;
  motion?: PixelLoaderMotion;
}

const DEFAULT_VARIANT: PixelLoaderVariant = "drive";
const DEFAULT_MOTION: PixelLoaderMotion = "live";
const CELL_INDEXES = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const;
const CENTER_CELL = 4;
const STATIC_FULL_CELL = 3;
const STATIC_HALF_CELLS = new Set([0, 4, 6]);
const DOT_DELAYS = [90, 180, 270, 0, 90, 180, 90, 180, 270] as const;
const BASE_OPACITY = "0.15";
const LIT_OPACITY = "1";
const HALF_OPACITY = "0.55";
const CENTER_OPACITY = "0.07";
const DOT_RADIUS = "999px";

const isOrbitLit = (cell: number): boolean => cell !== CENTER_CELL;

export const PixelLoader = (props: PixelLoaderProps) => {
  const variant = () => props.variant ?? DEFAULT_VARIANT;
  const motion = () => props.motion ?? DEFAULT_MOTION;
  const isOrbit = () => variant() === "orbit";
  const isStatic = () => motion() === "static";
  const isCenter = (cell: number): boolean => isOrbit() && cell === CENTER_CELL;
  const cellStyle = (cell: number): JSX.CSSProperties => {
    const style: JSX.CSSProperties = {};
    if (variant() === "dots") {
      style["border-radius"] = DOT_RADIUS;
      style["animation-delay"] = `${DOT_DELAYS[cell] ?? 0}ms`;
    }
    if (isStatic() || isCenter(cell)) {
      style.animation = "none";
    }
    let opacity = BASE_OPACITY;
    if (isStatic()) {
      if (cell === STATIC_FULL_CELL) {
        opacity = LIT_OPACITY;
      } else if (STATIC_HALF_CELLS.has(cell)) {
        opacity = HALF_OPACITY;
      }
    } else if (variant() === "drive" || isOrbitLit(cell)) {
      opacity = LIT_OPACITY;
    }
    if (isCenter(cell)) {
      opacity = CENTER_OPACITY;
    }
    style.opacity = opacity;
    return style;
  };

  return (
    <div
      aria-hidden="true"
      class={`v2-pixel-loader v2-pixel-loader--${variant()}`}
      data-motion={motion()}
      data-variant={variant()}
    >
      <For each={CELL_INDEXES}>
        {(cell) => (
          <span class="v2-pixel" data-cell={cell} style={cellStyle(cell)} />
        )}
      </For>
    </div>
  );
};
