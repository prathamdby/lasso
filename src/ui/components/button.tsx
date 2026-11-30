import type { JSX } from "solid-js";

export type ButtonTone = "quiet" | "primary" | "ghost" | "icon";

export interface ButtonProps {
  tone?: ButtonTone;
  label: string;
  icon?: JSX.Element | undefined;
  trail?: JSX.Element | undefined;
  disabled?: boolean;
  onClick?: ((event: MouseEvent) => void) | undefined;
  ref?: ((element: HTMLButtonElement) => void) | undefined;
  ariaLabel?: string;
}

const DEFAULT_TONE: ButtonTone = "quiet";

export const Button = (props: ButtonProps) => {
  const tone = () => props.tone ?? DEFAULT_TONE;
  const className = () => `v2-btn v2-btn--${tone()}`;
  const labelClassName = () =>
    tone() === "icon" ? "v2-sr-only" : "v2-btn__label";

  return (
    <button
      aria-label={props.ariaLabel}
      class={className()}
      data-tone={tone()}
      disabled={props.disabled}
      onClick={props.onClick}
      ref={props.ref}
      type="button"
    >
      <span class="v2-btn__icon">{props.icon}</span>
      <span class={labelClassName()}>{props.label}</span>
      <span class="v2-btn__trail">{props.trail}</span>
    </button>
  );
};
