import { For, Show } from "solid-js";

import { Kbd } from "./kbd";

export interface HintBarItem {
  readonly label: string;
  readonly keys?: readonly string[];
}

export interface HintBarProps {
  items: readonly HintBarItem[];
  dock?: boolean;
}

export const HintBar = (props: HintBarProps) => {
  const className = (): string =>
    props.dock === true ? "v2-hint-bar v2-hint-bar--dock" : "v2-hint-bar";

  return (
    <output aria-atomic="true" aria-live="polite" class={className()}>
      <For each={props.items}>
        {(item, index) => (
          <>
            <Show when={index() > 0}>
              <span aria-hidden="true" class="v2-hint-bar__sep" />
            </Show>
            <span class="v2-hint-bar__item">
              <span class="v2-hint-bar__label">{item.label}</span>
              <For each={item.keys}>{(key) => <Kbd label={key} />}</For>
            </span>
          </>
        )}
      </For>
    </output>
  );
};
