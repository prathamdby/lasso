import { For, Show } from "solid-js";
import type { JSX } from "solid-js";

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
              onPointerDown={(event) => {
                props.onHandlePointerDown?.(handle, event);
              }}
              onPointerMove={(event) => {
                props.onHandlePointerMove?.(event);
              }}
              onPointerUp={(event) => {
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
