/**
 * Floating dimensions readout for the picker and freestyle views.
 *
 * This element only carries the fixed position; the readout itself is one or
 * two float chips (tag + dimensions) beside the geometry, exactly like the
 * Doop frames. The chips are decorative and aria-hidden; the hint bar stays
 * the single live announcement. Entrance motion is CSS-owned; the position
 * itself never transitions so pointer tracking stays 1:1.
 */

import { Show } from "solid-js";
import type { JSX } from "solid-js";

import type { Size } from "../../core/coords";
import type { SelectionRect } from "../components";
import { Chip } from "../components";
import { formatDimensions } from "../copy";

export type SizeChipPlacement = "above" | "corner";

export interface SizeChipProps {
  readonly rect: SelectionRect;
  readonly tag?: string | undefined;
  readonly placement?: SizeChipPlacement | undefined;
  readonly viewport?: Size | undefined;
}

const CHIP_GAP_PX = 8;
const CHIP_HEIGHT_PX = 28;
const CHIP_MAX_WIDTH_PX = 240;
const EDGE_MARGIN_PX = 8;
const ABOVE_TRANSFORM = "translateY(-100%)";
const END_TRANSFORM = "translateX(-100%)";

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.min(Math.max(value, minimum), maximum);

export const SizeChip = (props: SizeChipProps) => {
  const placement = (): SizeChipPlacement => props.placement ?? "above";

  const viewportSize = (): Size => {
    if (
      props.viewport !== undefined &&
      props.viewport.width > 0 &&
      props.viewport.height > 0
    ) {
      return props.viewport;
    }
    return { width: window.innerWidth, height: window.innerHeight };
  };

  const position = (): JSX.CSSProperties => {
    const view = viewportSize();
    const left = clamp(
      props.rect.x,
      EDGE_MARGIN_PX,
      Math.max(EDGE_MARGIN_PX, view.width - CHIP_MAX_WIDTH_PX - EDGE_MARGIN_PX)
    );
    const belowTop = props.rect.y + props.rect.height + CHIP_GAP_PX;

    if (placement() === "above") {
      const aboveTop = props.rect.y - CHIP_GAP_PX;
      if (aboveTop - CHIP_HEIGHT_PX >= EDGE_MARGIN_PX) {
        return {
          left: `${left}px`,
          top: `${aboveTop}px`,
          transform: ABOVE_TRANSFORM,
        };
      }
      return {
        left: `${left}px`,
        top: `${Math.max(
          EDGE_MARGIN_PX,
          Math.min(belowTop, view.height - CHIP_HEIGHT_PX - EDGE_MARGIN_PX)
        )}px`,
      };
    }
    const aboveTop = props.rect.y - CHIP_HEIGHT_PX - CHIP_GAP_PX;
    const top =
      belowTop + CHIP_HEIGHT_PX <= view.height - EDGE_MARGIN_PX
        ? belowTop
        : Math.max(EDGE_MARGIN_PX, aboveTop);
    const right = props.rect.x + props.rect.width + CHIP_GAP_PX;
    const fitsRight = right + CHIP_MAX_WIDTH_PX <= view.width - EDGE_MARGIN_PX;
    if (fitsRight) {
      return { left: `${right}px`, top: `${top}px` };
    }

    return {
      left: `${Math.max(
        EDGE_MARGIN_PX,
        props.rect.x + props.rect.width - CHIP_GAP_PX
      )}px`,
      top: `${top}px`,
      transform: END_TRANSFORM,
    };
  };

  return (
    <div
      aria-hidden="true"
      class="v2-size-chip"
      data-placement={placement()}
      style={position()}
    >
      <Show when={props.tag}>
        {(tag) => <Chip label={tag()} tone="float" />}
      </Show>
      <Chip
        label={formatDimensions(props.rect.width, props.rect.height)}
        tone="float"
      />
    </div>
  );
};
