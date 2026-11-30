import { For } from "solid-js";
import type { JSX } from "solid-js";

export type SegmentedSize = "sm" | "md";

export interface SegmentedOption<T extends string> {
  readonly label: string;
  readonly value: T;
}

export interface SegmentedProps<T extends string> {
  legend: string;
  name: string;
  size?: SegmentedSize;
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  suppressMotion?: boolean;
}

const DEFAULT_SIZE: SegmentedSize = "md";

export const Segmented = <T extends string>(props: SegmentedProps<T>) => {
  const size = (): SegmentedSize => props.size ?? DEFAULT_SIZE;
  const optionRefs: (HTMLInputElement | undefined)[] = [];

  const isSelected = (value: T): boolean => value === props.value;

  const selectedIndex = (): number => {
    const index = props.options.findIndex((option) => isSelected(option.value));
    return index === -1 ? 0 : index;
  };

  const thumbStyle = (): JSX.CSSProperties => {
    const style: JSX.CSSProperties = {
      "--v2-seg-count": props.options.length,
      "--v2-seg-index": selectedIndex(),
    };
    if (props.suppressMotion === true) {
      style.transition = "none";
    }
    return style;
  };

  const selectIndex = (index: number): void => {
    const option = props.options[index];
    if (option === undefined) {
      return;
    }
    props.onChange(option.value);
    optionRefs[index]?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent, index: number): void => {
    if (props.disabled === true) {
      return;
    }

    const lastIndex = props.options.length - 1;
    if (lastIndex < 0) {
      return;
    }

    let nextIndex: number;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowRight": {
        nextIndex = index === lastIndex ? 0 : index + 1;
        break;
      }
      case "ArrowLeft":
      case "ArrowUp": {
        nextIndex = index === 0 ? lastIndex : index - 1;
        break;
      }
      case "Home": {
        nextIndex = 0;
        break;
      }
      case "End": {
        nextIndex = lastIndex;
        break;
      }
      default: {
        return;
      }
    }

    event.preventDefault();
    selectIndex(nextIndex);
  };

  return (
    <fieldset
      class={`v2-segmented v2-segmented--${size()}`}
      data-motion={props.suppressMotion === true ? "static" : "live"}
      data-name={props.name}
      data-size={size()}
      role="radiogroup"
    >
      <legend class="v2-sr-only">{props.legend}</legend>
      <span
        aria-hidden="true"
        class="v2-segmented__thumb"
        style={thumbStyle()}
      />
      <For each={props.options}>
        {(option, index) => {
          const optionId = (): string => `${props.name}-${index()}`;
          return (
            <span class="v2-segmented__option">
              <input
                aria-checked={isSelected(option.value) ? "true" : "false"}
                checked={isSelected(option.value)}
                class="v2-segmented__input"
                disabled={props.disabled}
                id={optionId()}
                name={props.name}
                onChange={() => {
                  props.onChange(option.value);
                }}
                onKeyDown={(event) => {
                  handleKeyDown(event, index());
                }}
                ref={(element) => {
                  optionRefs[index()] = element;
                }}
                tabIndex={isSelected(option.value) ? 0 : -1}
                type="radio"
                value={option.value}
              />
              <label class="v2-segmented__label" for={optionId()}>
                {option.label}
              </label>
            </span>
          );
        }}
      </For>
    </fieldset>
  );
};
