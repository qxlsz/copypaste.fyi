import { useEffect, useMemo, useRef } from "react";
import { Link2 } from "lucide-react";

import { formatLineRange, isLineInRange, type LineRange } from "../lib/lineAnchors";

interface CodeLinesViewProps {
  content: string;
  selectedRange: LineRange | null;
  onSelectRange: (range: LineRange | null) => void;
  onCopyLineLink?: (range: LineRange) => void;
  showCopyRangeBar?: boolean;
}

/**
 * Minimal flat line-numbered code viewer with clickable `#L12` / `#L12-L24`
 * line-range selection and safe plain-text rendering.
 */
export const CodeLinesView = ({
  content,
  selectedRange,
  onSelectRange,
  onCopyLineLink,
  showCopyRangeBar = true,
}: CodeLinesViewProps) => {
  const lines = useMemo(() => content.split(/\r?\n/u), [content]);
  const scrolledRef = useRef<string | null>(null);

  useEffect(() => {
    if (!selectedRange) return;
    const key = `${selectedRange.start}-${selectedRange.end}`;
    if (scrolledRef.current === key) return;
    scrolledRef.current = key;
    const row = document.getElementById(`L${selectedRange.start}`);
    row?.scrollIntoView?.({ block: "center", behavior: "auto" });
  }, [selectedRange]);

  const handleLineClick = (lineNumber: number, shiftKey: boolean) => {
    if (shiftKey && selectedRange) {
      const start = Math.min(selectedRange.start, lineNumber);
      const end = Math.max(selectedRange.start, lineNumber);
      onSelectRange({ start, end });
      return;
    }
    if (selectedRange && selectedRange.start === lineNumber && selectedRange.end === lineNumber) {
      onSelectRange(null);
      return;
    }
    onSelectRange({ start: lineNumber, end: lineNumber });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {showCopyRangeBar && selectedRange && onCopyLineLink && (
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-1.5 font-mono text-xs text-muted-foreground">
          <span>
            Selected <strong className="font-medium text-accent">{formatLineRange(selectedRange)}</strong>
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onCopyLineLink(selectedRange)}
              className="inline-flex items-center gap-1.5 rounded px-2 py-1 text-xs font-medium text-accent hover:bg-muted"
            >
              <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
              Copy link to {formatLineRange(selectedRange)}
            </button>
            <button
              type="button"
              onClick={() => onSelectRange(null)}
              className="rounded px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-text"
            >
              Clear
            </button>
          </div>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto font-mono text-[13px] leading-6">
        <div role="list" aria-label="Paste lines" className="min-w-max py-2">
          {lines.map((line, index) => {
            const lineNumber = index + 1;
            const highlighted = isLineInRange(lineNumber, selectedRange);
            return (
              <div
                key={lineNumber}
                id={`L${lineNumber}`}
                role="listitem"
                data-line={lineNumber}
                data-highlighted={highlighted ? "true" : undefined}
                className={
                  highlighted
                    ? "flex min-w-full bg-accent/10 border-l-2 border-accent"
                    : "flex min-w-full border-l-2 border-transparent hover:bg-muted/50"
                }
              >
                <button
                  type="button"
                  onClick={(event) => handleLineClick(lineNumber, event.shiftKey)}
                  aria-label={`Select line ${lineNumber}`}
                  aria-pressed={highlighted}
                  className={
                    highlighted
                      ? "w-12 shrink-0 select-none pr-3 text-right text-xs leading-6 text-accent font-medium"
                      : "w-12 shrink-0 select-none pr-3 text-right text-xs leading-6 text-muted-foreground hover:text-text"
                  }
                >
                  {lineNumber}
                </button>
                <span className="flex-1 whitespace-pre pr-4 text-text">{line || " "}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
