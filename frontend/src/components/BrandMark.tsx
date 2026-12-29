import clsx from "clsx";

export const BrandMark = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 36 36" fill="none" className={clsx("size-8", className)} aria-hidden="true">
    <path d="M2 14l16 9 16-9v5l-16 9L2 19z" fill="var(--color-accent)" />
    <path d="M2 22l16 9 16-9v5l-16 9L2 27z" fill="var(--foil-blue)" />
    <rect
      x="-11"
      y="-11"
      width="22"
      height="22"
      rx="2"
      transform="translate(18 10) scale(1 .55) rotate(45)"
      fill="currentColor"
      stroke="currentColor"
    />
  </svg>
);

export const Wordmark = () => (
  <span className="wordmark inline-flex items-center gap-2 text-[23px] font-bold tracking-[-0.055em]">
    <BrandMark />
    <span>
      copypaste<span className="text-accent">.fyi</span>
    </span>
  </span>
);
