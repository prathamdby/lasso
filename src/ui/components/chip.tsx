import type { JSX } from "solid-js";

export type ChipTone = "meta" | "key" | "ghost" | "inverse" | "float";
export type ChipShape = "chip" | "pill";

export interface ChipProps {
  tone?: ChipTone;
  shape?: ChipShape;
  label?: string;
  icon?: JSX.Element;
  class?: string;
}

const DEFAULT_TONE: ChipTone = "meta";
const DEFAULT_SHAPE: ChipShape = "chip";

export const Chip = (props: ChipProps) => {
  const tone = () => props.tone ?? DEFAULT_TONE;
  const shape = () => props.shape ?? DEFAULT_SHAPE;
  const className = () => {
    const custom = props.class ? ` ${props.class}` : "";
    const shapeModifier = shape() === "pill" ? " v2-chip--readout" : "";
    return `v2-chip v2-chip--${tone()}${shapeModifier}${custom}`;
  };

  return (
    <span class={className()} data-shape={shape()} data-tone={tone()}>
      <span class="v2-chip__icon">{props.icon}</span>
      <span class="v2-chip__label">{props.label}</span>
    </span>
  );
};
