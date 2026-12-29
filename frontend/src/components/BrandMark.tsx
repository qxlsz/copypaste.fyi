import clsx from "clsx";

export const BrandMark = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 36 36" fill="none" className={clsx("size-8", className)} aria-hidden="true">
    <rect
      x="2"
      y="3"
      width="21"
      height="25"
      rx="4"
      transform="rotate(-7 12 15)"
      stroke="currentColor"
      strokeWidth="2.5"
    />
    <path
      d="M14 8h12l8 8v14a4 4 0 0 1-4 4H14a4 4 0 0 1-4-4V12a4 4 0 0 1 4-4Z"
      fill="var(--color-accent)"
      stroke="var(--color-background)"
      strokeWidth="2"
    />
    <path d="M25 9v6a2 2 0 0 0 2 2h6" fill="var(--color-accent-foreground)" opacity=".6" />
    <path
      d="M16 22h11m-11 5h7"
      stroke="var(--color-accent-foreground)"
      strokeWidth="2"
      strokeLinecap="round"
    />
  </svg>
);

export const Wordmark = () => (
  <span className="inline-flex items-center gap-2 text-[21px] font-bold tracking-[-0.055em]">
    <BrandMark />
    <span>
      copypaste<span className="text-accent">.fyi</span>
    </span>
  </span>
);
