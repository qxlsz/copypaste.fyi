export const BrandMark = ({ className = "size-6" }: { className?: string }) => (
  <svg viewBox="0 0 29 29" fill="none" className={className} aria-hidden="true">
    <path
      d="M12 7H9a6 6 0 0 0 0 12h3M16 24V7h4a6 6 0 0 1 0 12h-4"
      stroke="currentColor"
      strokeWidth="3.5"
    />
  </svg>
);

export const Wordmark = () => (
  <span className="wordmark">
    <BrandMark />
    <span>
      copypaste<span className="text-muted-foreground">.fyi</span>
    </span>
  </span>
);
