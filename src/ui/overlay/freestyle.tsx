/**
 * Freestyle draw and locked views.
 *
 * Dragging cuts the selection out of the page scrim and paints the dashed
 * guide box, with the size readout beside the geometry. Locked uses the same
 * bright selection and eight handles as a picked element; its toolbar is
 * rendered by LockedToolbar.
 */

import { onCleanup, Show } from "solid-js";

import { HintBar, Selection } from "../components";
import type { HintBarItem } from "../components/hint-bar";
import type { ResizeHandle } from "../components/selection";
import { copy } from "../copy";
import type { OverlayModel } from "../state/overlay-model";
import { SizeChip } from "./size-chip";

export interface FreestyleProps {
  readonly model: OverlayModel;
}

const DRAG_HINTS = [
  { label: copy.dragToSelect },
  { label: copy.cancel, keys: [copy.esc] },
] as const satisfies readonly HintBarItem[];

export const Freestyle = (props: FreestyleProps) => {
  let startX = 0;
  let startY = 0;
  let activePointer: number | null = null;
  let cancelListeners: AbortController | null = null;

  const isDrawing = (): boolean => props.model.phase() === "drawing";

  const isLocked = (): boolean => {
    const phase = props.model.phase();
    return (
      (phase === "locked" || phase === "resizing") &&
      props.model.mode() === "freestyle" &&
      props.model.rect() !== null
    );
  };

  const resetDrag = (): void => {
    activePointer = null;
    cancelListeners?.abort();
    cancelListeners = null;
  };

  const handlePointerEnd = (event: PointerEvent): void => {
    if (activePointer !== event.pointerId) {
      return;
    }
    resetDrag();
    props.model.endResize();
  };

  onCleanup(resetDrag);

  const handlePointerDown = (
    handle: ResizeHandle,
    event: PointerEvent
  ): void => {
    if (event.button !== 0) {
      return;
    }

    const target = event.currentTarget;
    if (!(target instanceof HTMLElement)) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    startX = event.clientX;
    startY = event.clientY;
    activePointer = event.pointerId;

    const started = props.model.beginResize(handle, {
      viewport: props.model.viewport(),
      scroll: props.model.scroll(),
    });
    if (!started) {
      resetDrag();
      return;
    }

    target.setPointerCapture(event.pointerId);
    cancelListeners = new AbortController();
    target.addEventListener("pointercancel", handlePointerEnd, {
      signal: cancelListeners.signal,
    });
    target.addEventListener("lostpointercapture", handlePointerEnd, {
      signal: cancelListeners.signal,
    });
  };

  const handlePointerMove = (event: PointerEvent): void => {
    if (activePointer !== event.pointerId) {
      return;
    }
    props.model.updateResize(event.clientX - startX, event.clientY - startY, {
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
    });
  };

  const handlePointerUp = (event: PointerEvent): void => {
    if (activePointer !== event.pointerId) {
      return;
    }

    const target = event.currentTarget;
    resetDrag();
    if (
      target instanceof HTMLElement &&
      target.hasPointerCapture(event.pointerId)
    ) {
      target.releasePointerCapture(event.pointerId);
    }

    props.model.endResize();
  };

  return (
    <>
      <Show
        when={
          props.model.mode() === "freestyle" &&
          props.model.phase() === "preview"
        }
      >
        <HintBar dock items={DRAG_HINTS} />
      </Show>
      <Show when={isDrawing() ? props.model.rect() : null}>
        {(rect) => (
          <>
            <Selection live rect={rect()} tone="drag" />
            <SizeChip
              placement="corner"
              rect={rect()}
              viewport={props.model.viewport()}
            />
            <HintBar dock items={DRAG_HINTS} />
          </>
        )}
      </Show>

      <Show when={isLocked() ? props.model.rect() : null}>
        {(rect) => (
          <>
            <Selection
              live={props.model.phase() === "resizing"}
              onHandlePointerDown={handlePointerDown}
              onHandlePointerMove={handlePointerMove}
              onHandlePointerUp={handlePointerUp}
              rect={rect()}
              tone="locked"
            />
          </>
        )}
      </Show>
    </>
  );
};
