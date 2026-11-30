/**
 * Quick preview: the 36 px capsule docked below the host page's own chrome.
 *
 * The overlay root owns `pointer-events: none`; this capsule is the only
 * interactive surface, so hover-picking and drag-to-draw stay live behind it.
 * The preview itself opens instantly; only a locked toolbar animates.
 */

import { onMount } from "solid-js";

import { Button, Capsule, Divider, Icon, Kbd } from "../components";
import { copy } from "../copy";

export type QuickPreviewCaptureMode = "visible" | "fullpage";

export interface QuickPreviewProps {
  readonly onCapture: (mode: QuickPreviewCaptureMode) => void;
  readonly onPick: () => void;
  readonly onDraw: () => void;
  readonly onClose: () => void;
}

export const QuickPreview = (props: QuickPreviewProps) => {
  let firstAction: HTMLButtonElement | undefined;

  onMount(() => {
    firstAction?.focus({ preventScroll: true });
  });

  return (
    <Capsule ariaLabel="Quick capture" class="v2-quick-preview" role="toolbar">
      <Button
        icon={<Icon name="visible" />}
        label={copy.captureVisibleArea}
        onClick={() => {
          props.onCapture("visible");
        }}
        ref={(element) => {
          firstAction = element;
        }}
        tone="quiet"
      />
      <Button
        icon={<Icon name="fullpage" />}
        label={copy.captureFullPage}
        onClick={() => {
          props.onCapture("fullpage");
        }}
        tone="quiet"
      />
      <Divider />
      <Button
        icon={<Icon name="pick" />}
        label={copy.pickElement}
        onClick={() => {
          props.onPick();
        }}
        tone="quiet"
      />
      <Button
        icon={<Icon name="freestyle" />}
        label={copy.drawFreestyle}
        onClick={() => {
          props.onDraw();
        }}
        tone="quiet"
      />
      <Divider />
      <Button
        label={copy.close}
        onClick={() => {
          props.onClose();
        }}
        tone="quiet"
        trail={<Kbd label={copy.esc} />}
      />
    </Capsule>
  );
};
