/** Vane's mark: a weather-vane arrow in a rounded tile. */
export function LogoMark({ size = 26 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 32 32"
      width={size}
      height={size}
      aria-hidden="true"
      className="logo-mark"
    >
      <rect width="32" height="32" rx="8" fill="var(--ink)" />
      <path
        d="M7 16h14"
        stroke="#ffffff"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      <path d="M26 16l-6.5-4.5v9z" fill="var(--accent-bright)" />
      <path
        d="M7 16l-1.6-3.6M7 16l-1.6 3.6M10.5 16l-1.6-3.6M10.5 16l-1.6 3.6"
        stroke="#ffffff"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function Logo() {
  return (
    <>
      <LogoMark />
      <span>Vane</span>
    </>
  );
}
