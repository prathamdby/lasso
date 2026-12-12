import { For, Show } from "solid-js";
import type { JSX } from "solid-js";

import type { Point, Size } from "../../core/coords";

export type ResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
export type SelectionTone = "locked" | "hover" | "drag" | "member";

export interface SelectionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SelectionProps {
  tone: SelectionTone;
  rect: SelectionRect;
  // Committed box the handles stay on while `rect` previews a larger union.
  anchor?: SelectionRect;
  handleBounds?: Size | undefined;
  grow?: boolean;
  live?: boolean;
  onHandlePointerDown?: (handle: ResizeHandle, event: PointerEvent) => void;
  onHandlePointerMove?: (event: PointerEvent) => void;
  onHandlePointerUp?: (event: PointerEvent) => void;
}

const HANDLES = [
  "nw",
  "n",
  "ne",
  "e",
  "se",
  "s",
  "sw",
  "w",
] as const satisfies readonly ResizeHandle[];

const HANDLE_LABELS: Record<ResizeHandle, string> = {
  nw: "top left",
  n: "top",
  ne: "top right",
  e: "right",
  se: "bottom right",
  s: "bottom",
  sw: "bottom left",
  w: "left",
};

const SELECTION_LABEL = "Selection";

const HANDLE_EDGE: Record<
  ResizeHandle,
  (rect: SelectionRect) => { readonly left: number; readonly top: number }
> = {
  nw: (rect) => ({ left: rect.x, top: rect.y }),
  n: (rect) => ({ left: rect.x + rect.width / 2, top: rect.y }),
  ne: (rect) => ({ left: rect.x + rect.width, top: rect.y }),
  e: (rect) => ({ left: rect.x + rect.width, top: rect.y + rect.height / 2 }),
  se: (rect) => ({ left: rect.x + rect.width, top: rect.y + rect.height }),
  s: (rect) => ({ left: rect.x + rect.width / 2, top: rect.y + rect.height }),
  sw: (rect) => ({ left: rect.x, top: rect.y + rect.height }),
  w: (rect) => ({ left: rect.x, top: rect.y + rect.height / 2 }),
};

const HANDLE_RADIUS = 12;

const handlePosition = (point: number, bound?: number): number => {
  if (bound === undefined) {
    return point;
  }
  const inset = Math.min(HANDLE_RADIUS, bound / 2);
  return Math.max(inset, Math.min(point, bound - inset));
};

export const handleInset = (
  handle: ResizeHandle,
  rect: SelectionRect,
  bounds: Size
): Point => {
  const { left, top } = HANDLE_EDGE[handle](rect);
  return {
    x: handlePosition(left, bounds.width) - left,
    y: handlePosition(top, bounds.height) - top,
  };
};

const anchoredHandleStyle = (
  handle: ResizeHandle,
  anchor: SelectionRect,
  bounds?: Size
): JSX.CSSProperties => {
  const point = HANDLE_EDGE[handle](anchor);
  return {
    position: "fixed",
    left: `${handlePosition(point.left, bounds?.width)}px`,
    top: `${handlePosition(point.top, bounds?.height)}px`,
    right: "auto",
    bottom: "auto",
    transform: "translate(-50%, -50%)",
  };
};

export const Selection = (props: SelectionProps) => {
  const isLocked = () => props.tone === "locked";
  const className = () => {
    const toneModifier = isLocked() ? "" : ` v2-selection--${props.tone}`;
    return `v2-selection${toneModifier}`;
  };
  const rectStyle = (): JSX.CSSProperties => ({
    left: `${props.rect.x}px`,
    top: `${props.rect.y}px`,
    width: `${props.rect.width}px`,
    height: `${props.rect.height}px`,
  });

  return (
    <div
      aria-label={isLocked() ? SELECTION_LABEL : undefined}
      class={className()}
      data-anchored={props.anchor === undefined ? undefined : "true"}
      data-grow={props.grow === true ? "true" : undefined}
      data-live={props.live === true ? "true" : undefined}
      data-tone={props.tone}
      role={isLocked() ? "group" : undefined}
      style={rectStyle()}
    >
      <Show when={isLocked()}>
        <For each={HANDLES}>
          {(handle) => (
            <button
              class={`v2-handle v2-handle--${handle}`}
              data-handle={handle}
              style={
                props.anchor === undefined
                  ? undefined
                  : anchoredHandleStyle(
                      handle,
                      props.anchor,
                      props.handleBounds
                    )
              }
              on:pointerdown={(event) => {
                props.onHandlePointerDown?.(handle, event);
              }}
              on:pointermove={(event) => {
                props.onHandlePointerMove?.(event);
              }}
              on:pointerup={(event) => {
                props.onHandlePointerUp?.(event);
              }}
              type="button"
            >
              <span class="v2-sr-only">{`Resize ${HANDLE_LABELS[handle]}`}</span>
            </button>
          )}
        </For>
      </Show>
    </div>
  );
};
