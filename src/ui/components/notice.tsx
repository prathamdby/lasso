import { Show } from "solid-js";
import type { JSX } from "solid-js";

import { Icon } from "./icon";

export type NoticeTone = "info" | "warning" | "critical";

export interface NoticeProps {
  tone: NoticeTone;
  title: string;
  body?: string;
  actions?: JSX.Element | undefined;
  icon?: JSX.Element | undefined;
}

export const Notice = (props: NoticeProps) => {
  const isCritical = (): boolean => props.tone === "critical";

  return (
    <div
      aria-atomic="true"
      class={`v2-notice v2-notice--${props.tone}`}
      data-tone={props.tone}
      role={isCritical() ? "alert" : "status"}
    >
      <span aria-hidden="true" class="v2-notice__icon">
        {props.icon ?? <Icon name={isCritical() ? "error" : "warning"} />}
      </span>
      <div class="v2-notice__text">
        <p class="v2-notice__title">{props.title}</p>
        <Show when={props.body}>
          <p class="v2-notice__body">{props.body}</p>
        </Show>
      </div>
      <Show when={props.actions}>
        <span class="v2-notice__actions">{props.actions}</span>
      </Show>
    </div>
  );
};
