export interface KbdProps {
  label: string;
}

export const Kbd = (props: KbdProps) => <kbd class="v2-kbd">{props.label}</kbd>;
