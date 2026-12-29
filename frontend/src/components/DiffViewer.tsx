import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Link2 } from "lucide-react";

import { parseUnifiedDiff, type DiffFile } from "../lib/diff";
import { formatLineRange, isLineInRange, type LineRange } from "../lib/lineAnchors";

interface DiffViewerProps {
  content: string;
  selectedRange: LineRange | null;
  onSelectRange: (range: LineRange | null) => void;
  onCopyLineLink?: (range: LineRange) => void;
}

const lineSurfaceClass = (kind: DiffFile["lines"][number]["kind"], highlighted: boolean): string => {
  if (highlighted) {
    return "bg-accent/15 border-l-2 border-accent";
  }
  switch (kind) {
    case "add":
      return "diff-line-add border-l-2 border-transparent";
    case "del":
      return "diff-line-del border-l-2 border-transparent";
    case "hunk":
      return "bg-muted/60 text-muted-foreground border-l-2 border-transparent";
    case "meta":
      return "text-muted-foreground border-l-2 border-transparent";
    default:
      return "border-l-2 border-transparent hover:bg-muted/40";
  }
};

/**
 * Minimal unified diff viewer with flat green/red tinting, collapsible file
 * headers, and clickable `#L` line anchors. Strictly plain-text (zero HTML).
 */
export const DiffViewer = ({
  content,
  selectedRange,
  onSelectRange,
  onCopyLineLink,
}: DiffViewerProps) => {
  const files = useMemo(() => parseUnifiedDiff(content), [content]);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const scrolledRef = useRef<string | null>(null);

  useEffect(() => {
    if (!selectedRange) return;
    const key = `${selectedRange.start}-${selectedRange.end}`;
    if (scrolledRef.current === key) return;
    scrolledRef.current = key;
    document.getElementById(`L${selectedRange.start}`)?.scrollIntoView?.({
      block: "center",
      behavior: "auto",
    });
  }, [selectedRange]);

  const toggleFile = (fileId: string) => {
    setCollapsed((prev) => ({ ...prev, [fileId]: !prev[fileId] }));
  };

  const handleLineClick = (sourceLine: number, shiftKey: boolean) => {
    if (shiftKey && selectedRange) {
      const start = Math.min(selectedRange.start, sourceLine);
      const end = Math.max(selectedRange.start, sourceLine);
      onSelectRange({ start, end });
      return;
    }
    if (selectedRange && selectedRange.start === sourceLine && selectedRange.end === sourceLine) {
      onSelectRange(null);
      return;
    }
    onSelectRange({ start: sourceLine, end: sourceLine });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {selectedRange && onCopyLineLink && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1.5 font-mono text-xs text-muted-foreground">
          <span className="whitespace-nowrap">
            Highlighted{" "}
            <strong className="font-medium text-accent">{formatLineRange(selectedRange)}</strong>
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onCopyLineLink(selectedRange)}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded px-2 py-1 text-xs font-medium text-accent hover:bg-muted"
            >
              <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
              Copy {formatLineRange(selectedRange)}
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
      <div className="min-h-0 flex-1 overflow-auto py-2 space-y-3">
        {files.map((file) => {
          const isCollapsed = Boolean(collapsed[file.id]);
          return (
            <section
              key={file.id}
              aria-label={`Diff for ${file.displayPath}`}
              className="overflow-hidden rounded-md border border-border bg-surface"
            >
              <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
                <button
                  type="button"
                  onClick={() => toggleFile(file.id)}
                  aria-expanded={!isCollapsed}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left font-mono text-xs font-medium text-text"
                >
                  {isCollapsed ? (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  )}
                  <span className="truncate">{file.displayPath}</span>
                </button>
                <span className="flex shrink-0 items-center gap-2 font-mono text-xs">
                  <span className="text-accent">+{file.additions}</span>
                  <span className="text-danger">-{file.deletions}</span>
                </span>
              </header>
              {!isCollapsed && (
                <div className="overflow-x-auto font-mono text-[13px] leading-6">
                  <div className="min-w-max py-1">
                    {file.lines.map((line) => {
                      const highlighted = isLineInRange(line.sourceLine, selectedRange);
                      return (
                        <div
                          key={line.sourceLine}
                          id={`L${line.sourceLine}`}
                          data-line={line.sourceLine}
                          data-diff-kind={line.kind}
                          data-highlighted={highlighted ? "true" : undefined}
                          className={`flex min-w-full ${lineSurfaceClass(line.kind, highlighted)}`}
                        >
                          <button
                            type="button"
                            onClick={(event) => handleLineClick(line.sourceLine, event.shiftKey)}
                            aria-label={`Select line ${line.sourceLine}`}
                            aria-pressed={highlighted}
                            className={`w-11 shrink-0 select-none pr-2 text-right text-[11px] leading-6 ${
                              highlighted ? "text-accent font-medium" : "text-muted-foreground hover:text-text"
                            }`}
                          >
                            {line.oldLine ?? ""}
                          </button>
                          <button
                            type="button"
                            onClick={(event) => handleLineClick(line.sourceLine, event.shiftKey)}
                            aria-label={`Select new line ${line.sourceLine}`}
                            tabIndex={-1}
                            className={`w-11 shrink-0 select-none pr-3 text-right text-[11px] leading-6 ${
                              highlighted ? "text-accent font-medium" : "text-muted-foreground hover:text-text"
                            }`}
                          >
                            {line.newLine ?? ""}
                          </button>
                          <span className="flex-1 whitespace-pre pr-4 text-text">
                            {line.text || " "}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
};
