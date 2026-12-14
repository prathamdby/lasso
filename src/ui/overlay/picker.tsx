/**
 * Element picker.
 *
 * Hover: steel outline over the page with a float readout and a hint bar; the
 * page stays interactive because nothing here paints a scrim.
 * Locked: the bright cutout selection, handles, dashed members, count chip.
 * Shift-hover paints the frame at the union the box would grow to. Handles stay
 * on the committed rect, and the capture does not change until the click.
 *
 * All state comes from the overlay model. Resize handles only translate pointer
 * movement into model commands; the model owns geometry and modifiers.
 */

import { createMemo, For, onCleanup, Show } from "solid-js";

import { Chip, HintBar, Selection } from "../components";
import type { HintBarItem } from "../components/hint-bar";
import type { ResizeHandle, SelectionRect } from "../components/selection";
import { handleInset } from "../components/selection";
import { copy } from "../copy";
import type { OverlayModel } from "../state/overlay-model";
import { SizeChip } from "./size-chip";

export interface PickerProps {
  readonly model: OverlayModel;
}

const HOVER_HINTS = [
  { label: copy.clickToPick },
  { label: copy.deepPick },
  { label: copy.shiftClickToAdd },
  { label: copy.cancel, keys: [copy.esc] },
] as const satisfies readonly HintBarItem[];

const MEMBER_GAP_PX = 8;
const COUNT_CHIP_HEIGHT_PX = 20;
const EDGE_MARGIN_PX = 8;

const rectsDiffer = (left: SelectionRect, right: SelectionRect): boolean =>
  left.x !== right.x ||
  left.y !== right.y ||
  left.width !== right.width ||
  left.height !== right.height;

// Take up the grip inset on the first inward move, never on a press alone.
const resizeDelta = (delta: number, inset: number): number =>
  delta * inset > 0 ? delta + inset : delta;

export const Picker = (props: PickerProps) => {
  let startX = 0;
  let startY = 0;
  let dragInset = { x: 0, y: 0 };
  let activePointer: number | null = null;
  let cancelListeners: AbortController | null = null;

  const isLocked = (): boolean => {
    const phase = props.model.phase();
    const mode = props.model.mode();
    return (
      (phase === "locked" || phase === "resizing") &&
      (mode === "element" || mode === "fullpage" || mode === "visible") &&
      props.model.rect() !== null
    );
  };

  const hoverTag = (): string | undefined => {
    const target = props.model.hoverTarget();
    return target === null ? undefined : target.tagName.toLowerCase();
  };

  const members = createMemo<readonly SelectionRect[]>(() => {
    // Track viewport and scroll so member boxes are re-measured after context
    // changes.
    props.model.viewport();
    props.model.scroll();
    return props.model.pickMembers().map((element) => {
      const box = element.getBoundingClientRect();
      return {
        x: box.left,
        y: box.top,
        width: box.width,
        height: box.height,
      };
    });
  });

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
    const rect = props.model.rect();
    dragInset =
      rect === null || props.model.mode() === "element"
        ? { x: 0, y: 0 }
        : handleInset(handle, rect, props.model.viewport());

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
    props.model.updateResize(
      resizeDelta(event.clientX - startX, dragInset.x),
      resizeDelta(event.clientY - startY, dragInset.y),
      {
        shiftKey: event.shiftKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
      }
    );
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
          props.model.phase() === "hover" && props.model.mode() !== "freestyle"
            ? props.model.hoverRect()
            : null
        }
      >
        {(rect) => (
          <>
            <Selection rect={rect()} tone="hover" />
            <SizeChip
              placement="above"
              rect={rect()}
              tag={hoverTag()}
              viewport={props.model.viewport()}
            />
            <HintBar dock items={HOVER_HINTS} />
          </>
        )}
      </Show>

      <Show when={isLocked() ? props.model.frameRect() : null}>
        {(rect) => {
          const committed = () => props.model.rect() ?? rect();
          return (
            <>
              <Show when={props.model.pickCount() > 1}>
                <For each={members()}>
                  {(memberRect) => (
                    <Selection rect={memberRect} tone="member" />
                  )}
                </For>
              </Show>

              <Selection
                anchor={committed()}
                handleBounds={
                  props.model.mode() === "element"
                    ? undefined
                    : props.model.viewport()
                }
                grow={rectsDiffer(committed(), rect())}
                live={props.model.phase() === "resizing"}
                onHandlePointerDown={handlePointerDown}
                onHandlePointerMove={handlePointerMove}
                onHandlePointerUp={handlePointerUp}
                rect={rect()}
                tone="locked"
              />

              <Show when={props.model.pickCount() > 1}>
                <span
                  class="v2-selection__count"
                  style={{
                    left: `${Math.max(EDGE_MARGIN_PX, committed().x)}px`,
                    position: "fixed",
                    top: `${Math.max(
                      EDGE_MARGIN_PX,
                      committed().y - MEMBER_GAP_PX - COUNT_CHIP_HEIGHT_PX
                    )}px`,
                  }}
                >
                  <Chip
                    label={`${props.model.pickCount()} elements`}
                    tone="float"
                  />
                </span>
              </Show>
            </>
          );
        }}
      </Show>
    </>
  );
};
