export interface LogoProps {
  size?: number;
}

const DEFAULT_SIZE = 18;

export const Logo = (props: LogoProps) => {
  const size = () => props.size ?? DEFAULT_SIZE;

  return (
    <svg
      aria-hidden="true"
      class="v2-logo"
      fill="none"
      height={size()}
      stroke="currentColor"
      stroke-linecap="round"
      stroke-linejoin="round"
      stroke-width="1.6"
      style={{ width: `${size()}px`, height: `${size()}px` }}
      viewBox="0 0 24 24"
      width={size()}
    >
      <path d="M18.5 20.5c-3.6 0-6.9-1.9-8.6-5.3C6 14.3 3.5 12.1 3.5 9.5c0-3.3 3.8-6 8.5-6s8.5 2.7 8.5 6-3.8 6-8.5 6c-1.4 0-2.7-.2-3.9-.7" />
    </svg>
  );
};
