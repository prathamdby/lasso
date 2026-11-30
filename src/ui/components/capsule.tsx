import type { JSX } from "solid-js";

export type CapsuleChrome = "solid" | "bare";
export type CapsuleMotion = "rest" | "enter" | "leaving";
export type CapsuleRole = "toolbar" | "dialog" | "status";

export interface CapsuleProps {
  chrome?: CapsuleChrome;
  motion?: CapsuleMotion;
  role?: CapsuleRole;
  ariaLabel?: string;
  class?: string;
  style?: JSX.CSSProperties;
  ref?: (element: HTMLDivElement) => void;
  live?: boolean;
  children: JSX.Element;
}

const DEFAULT_CHROME: CapsuleChrome = "solid";
const DEFAULT_MOTION: CapsuleMotion = "rest";

export const Capsule = (props: CapsuleProps) => {
  const chrome = () => props.chrome ?? DEFAULT_CHROME;
  const motion = () => props.motion ?? DEFAULT_MOTION;
  const className = () => {
    const custom = props.class ? ` ${props.class}` : "";
    const chromeModifier = chrome() === "bare" ? " v2-capsule--flat" : "";
    const motionModifier =
      motion() === "rest" ? "" : ` v2-capsule--${motion()}`;
    return `v2-capsule${chromeModifier}${motionModifier}${custom}`;
  };

  return (
    <div
      aria-label={props.ariaLabel}
      class={className()}
      data-chrome={chrome()}
      data-live={props.live === true ? "true" : undefined}
      data-motion={motion()}
      ref={props.ref}
      role={props.role}
      style={props.style}
    >
      {props.children}
    </div>
  );
};
