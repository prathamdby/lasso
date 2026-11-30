/**
 * Actions for a locked selection.
 *
 * Picker locks add the outset control (D12). Freestyle, visible, and full-page
 * locks keep the shorter layout. The capsule is clamped to the viewport and
 * prefers to sit 6 px below the selection, flipping above when it would clip.
 */

import { createEffect, createSignal, on, onMount, Show } from "solid-js";
import type { JSX } from "solid-js";

import type { Size } from "../../core/coords";
import { INSET_VALUES, isInsetPx } from "../../settings";
import type { InsetPx } from "../../settings";
import { Button, Capsule, Chip, Divider, Icon, Segmented } from "../components";
import type { SegmentedOption } from "../components";
import { copy, formatDimensions } from "../copy";
import type { OverlayModel } from "../state/overlay-model";

export interface LockedToolbarProps {
  readonly model: OverlayModel;
  readonly onCopy: () => void;
  readonly onSave: () => void;
  readonly onClose: () => void;
  readonly onInsetChange: (insetPx: InsetPx) => void;
}

const INSET_LABEL = "Outset";
const SAVE_LABEL = "Save";
const TOOLBAR_GAP_PX = 6;
const TOP_DOCK_PX = 76;
const EDGE_MARGIN_PX = 8;
const TOOLBAR_HEIGHT_PX = 36;
const ELEMENT_FALLBACK_WIDTH_PX = 520;
const SIMPLE_FALLBACK_WIDTH_PX = 300;

const INSET_OPTIONS: readonly SegmentedOption<string>[] = INSET_VALUES.map(
  (value) => ({ label: String(value), value: String(value) })
);

type ToolbarPlacement = "above" | "below";

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.min(Math.max(value, minimum), maximum);

export const LockedToolbar = (props: LockedToolbarProps) => {
  let capsule: HTMLDivElement | undefined;
  const [measured, setMeasured] = createSignal<Size>({
    width: 0,
    height: 0,
  });

  const measure = (): void => {
    if (capsule === undefined) {
      return;
    }
    const box = capsule.getBoundingClientRect();
    if (box.width > 0 && box.height > 0) {
      setMeasured((current) =>
        current.width === box.width && current.height === box.height
          ? current
          : { width: box.width, height: box.height }
      );
    }
  };

  onMount(measure);
  createEffect(
    on(
      () =>
        [
          props.model.mode(),
          props.model.rect(),
          props.model.insetPx(),
        ] as const,
      () => {
        measure();
      },
      { defer: true }
    )
  );

  const size = (): Size => {
    const box = measured();
    if (box.width > 0 && box.height > 0) {
      return box;
    }
    return {
      width:
        props.model.mode() === "element"
          ? ELEMENT_FALLBACK_WIDTH_PX
          : SIMPLE_FALLBACK_WIDTH_PX,
      height: TOOLBAR_HEIGHT_PX,
    };
  };

  const viewportSize = (): Size => {
    const viewport = props.model.viewport();
    if (viewport.width > 0 && viewport.height > 0) {
      return viewport;
    }
    return { width: window.innerWidth, height: window.innerHeight };
  };

  const isTopDocked = (): boolean =>
    props.model.mode() === "visible" || props.model.mode() === "fullpage";

  const placement = (): ToolbarPlacement => {
    if (isTopDocked()) {
      return "below";
    }
    const rect = props.model.rect();
    if (rect === null) {
      return "below";
    }
    const view = viewportSize();
    const below = rect.y + rect.height + TOOLBAR_GAP_PX;
    return below + size().height <= view.height - EDGE_MARGIN_PX
      ? "below"
      : "above";
  };

  const toolbarStyle = (): JSX.CSSProperties => {
    const view = viewportSize();
    const box = size();
    const place = placement();
    const shift = place === "below" ? "-6px" : "6px";
    const origin = place === "below" ? "50% 0%" : "50% 100%";

    if (isTopDocked()) {
      return {
        left: `${Math.max(EDGE_MARGIN_PX, (view.width - box.width) / 2)}px`,
        "max-width": `calc(100vw - ${EDGE_MARGIN_PX * 2}px)`,
        top: `${TOP_DOCK_PX}px`,
        "transform-origin": origin,
        "--v2-toolbar-shift": shift,
      };
    }

    const rect = props.model.rect();
    if (rect === null) {
      return {
        left: `${EDGE_MARGIN_PX}px`,
        "max-width": `calc(100vw - ${EDGE_MARGIN_PX * 2}px)`,
        top: `${TOP_DOCK_PX}px`,
        "transform-origin": origin,
        "--v2-toolbar-shift": shift,
      };
    }

    const center = rect.x + rect.width / 2;
    const left = clamp(
      center - box.width / 2,
      EDGE_MARGIN_PX,
      Math.max(EDGE_MARGIN_PX, view.width - box.width - EDGE_MARGIN_PX)
    );
    const top =
      place === "below"
        ? rect.y + rect.height + TOOLBAR_GAP_PX
        : rect.y - box.height - TOOLBAR_GAP_PX;

    return {
      left: `${left}px`,
      "max-width": `calc(100vw - ${EDGE_MARGIN_PX * 2}px)`,
      top: `${Math.max(EDGE_MARGIN_PX, top)}px`,
      "transform-origin": origin,
      "--v2-toolbar-shift": shift,
    };
  };

  const dimensions = (): string => {
    const rect = props.model.rect();
    return rect === null ? "" : formatDimensions(rect.width, rect.height);
  };

  const insetValue = (): string => String(props.model.insetPx());

  const changeInset = (value: string): void => {
    const parsed = Number(value);
    if (!isInsetPx(parsed) || props.model.insetPx() === parsed) {
      return;
    }
    props.onInsetChange(parsed);
  };

  return (
    <Capsule
      ariaLabel="Selection actions"
      class="v2-toolbar v2-toolbar--enter"
      live={props.model.phase() === "resizing"}
      motion="enter"
      ref={(element) => {
        capsule = element;
      }}
      role="toolbar"
      style={toolbarStyle()}
    >
      <Chip label={dimensions()} shape="pill" tone="meta" />
      <Divider />

      <Show when={props.model.mode() === "element"}>
        <span class="v2-toolbar__group">
          <span aria-hidden="true" class="v2-toolbar__inset-label">
            {INSET_LABEL}
          </span>
          <Segmented
            legend={INSET_LABEL}
            name="toolbar-inset"
            onChange={changeInset}
            options={INSET_OPTIONS}
            size="sm"
            value={insetValue()}
          />
        </span>
        <Divider />
      </Show>

      <span class="v2-toolbar__group">
        <Button
          icon={<Icon name="copy" />}
          label={copy.copy}
          onClick={props.onCopy}
          tone="primary"
          trail={<Chip label="C" tone="inverse" />}
        />
        <Button
          icon={<Icon name="save" />}
          label={SAVE_LABEL}
          onClick={props.onSave}
          tone="quiet"
          trail={<Chip label="S" tone="ghost" />}
        />
      </span>
      <Divider />
      <Button
        icon={<Icon name="close" />}
        label={copy.close}
        onClick={props.onClose}
        tone="icon"
      />
    </Capsule>
  );
};
