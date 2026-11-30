import type { JSX } from "solid-js";

export type BadgeTone = "done" | "error";
export type BadgeMotion = "enter" | "rest";

export interface BadgeProps {
  tone: BadgeTone;
  motion?: BadgeMotion;
}

const DEFAULT_MOTION: BadgeMotion = "rest";
const BADGE_SIZE: JSX.CSSProperties = { width: "20px", height: "20px" };

export const Badge = (props: BadgeProps) => {
  const motion = () => props.motion ?? DEFAULT_MOTION;
  const toneClass = () => (props.tone === "error" ? " v2-badge--error" : "");
  const motionClass = () => (motion() === "enter" ? " v2-badge--pop" : "");

  return (
    <span
      aria-hidden="true"
      class={`v2-badge${toneClass()}${motionClass()}`}
      data-motion={motion()}
      data-tone={props.tone}
      style={BADGE_SIZE}
    >
      <svg
        class="v2-badge__ok"
        fill="none"
        height="12"
        stroke="currentColor"
        stroke-linecap="round"
        stroke-linejoin="round"
        stroke-width="3"
        viewBox="0 0 24 24"
        width="12"
      >
        <path d="M5 12.5l4.5 4.5L19 7.5" />
      </svg>
      <svg
        class="v2-badge__x"
        fill="none"
        height="11"
        stroke="currentColor"
        stroke-linecap="round"
        stroke-linejoin="round"
        stroke-width="3"
        viewBox="0 0 24 24"
        width="11"
      >
        <path d="M17 7L7 17M7 7l10 10" />
      </svg>
    </span>
  );
};
