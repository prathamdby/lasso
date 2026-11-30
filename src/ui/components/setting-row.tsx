import { Show } from "solid-js";
import type { JSX } from "solid-js";

export interface SettingRowProps {
  label: string;
  hint?: string;
  control: JSX.Element;
}

export const SettingRow = (props: SettingRowProps) => (
  <div class="v2-setting-row">
    <span class="v2-setting-row__label">
      {props.label}
      <Show when={props.hint}>
        <span class="v2-setting-row__hint">{props.hint}</span>
      </Show>
    </span>
    <span class="v2-setting-row__control">{props.control}</span>
  </div>
);
