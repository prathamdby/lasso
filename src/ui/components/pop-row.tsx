import { For, Show } from "solid-js";
import type { JSX } from "solid-js";

import { Chip } from "./chip";
import { Icon } from "./icon";
import type { IconName } from "./icon";

export interface PopRowProps {
  label: string;
  icon?: IconName;
  shortcut?: readonly string[];
  trail?: JSX.Element | undefined;
  current?: boolean;
  disabled?: boolean;
  onClick?: ((event: MouseEvent) => void) | undefined;
  ref?: ((element: HTMLButtonElement) => void) | undefined;
}

export const PopRow = (props: PopRowProps) => (
  <button
    aria-current={props.current === true ? "true" : undefined}
    class="v2-pop-row"
    disabled={props.disabled}
    onClick={props.onClick}
    ref={props.ref}
    type="button"
  >
    <Show when={props.icon}>
      {(name) => (
        <span class="v2-pop-row__icon">
          <Icon name={name()} size={18} />
        </span>
      )}
    </Show>
    <span class="v2-pop-row__label">{props.label}</span>
    <Show when={props.trail !== undefined || (props.shortcut?.length ?? 0) > 0}>
      <span class="v2-pop-row__meta">
        <For each={props.shortcut}>
          {(key) => <Chip label={key} tone="key" />}
        </For>
        {props.trail}
      </span>
    </Show>
  </button>
);
