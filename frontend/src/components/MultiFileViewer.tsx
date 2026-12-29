import { useMemo, useState } from "react";
import { Copy, Download, FileCode2, Image as ImageIcon, ShieldCheck } from "lucide-react";
import { toast } from "sonner";

import { isUnifiedDiff } from "../lib/diff";
import type { LineRange } from "../lib/lineAnchors";
import { isSafeImageEntry, type MultiFileBundle } from "../lib/multiFile";
import { CodeLinesView } from "./CodeLinesView";
import { DiffViewer } from "./DiffViewer";

interface MultiFileViewerProps {
  bundle: MultiFileBundle;
  selectedRange: LineRange | null;
  onSelectRange: (range: LineRange | null) => void;
  onCopyLineLink?: (range: LineRange) => void;
}

/**
 * Minimal multi-file & EXIF-scrubbed image bundle viewer.
 * Renders crisp file tabs with subtle green active accent and safe text/image
 * renderers (never SVG or HTML execution).
 */
export const MultiFileViewer = ({
  bundle,
  selectedRange,
  onSelectRange,
  onCopyLineLink,
}: MultiFileViewerProps) => {
  const [activeIndex, setActiveIndex] = useState(0);
  const safeIndex = activeIndex < bundle.files.length ? activeIndex : 0;
  const activeFile = bundle.files[safeIndex];
  const isImage = activeFile ? isSafeImageEntry(activeFile) : false;
  const isDiff = useMemo(
    () => (!isImage && activeFile ? isUnifiedDiff(activeFile.content) : false),
    [activeFile, isImage],
  );

  if (!activeFile) return null;

  const handleCopyActiveFile = async () => {
    if (isImage) return;
    try {
      await navigator.clipboard.writeText(activeFile.content);
      toast.success(`Copied ${activeFile.name}`);
    } catch {
      toast.error("Unable to copy file");
    }
  };

  const handleDownloadImage = () => {
    if (!isImage || !activeFile.mimeType) return;
    const dataUrl = `data:${activeFile.mimeType};base64,${activeFile.content}`;
    const anchor = document.createElement("a");
    anchor.href = dataUrl;
    anchor.download = activeFile.name;
    anchor.click();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        role="tablist"
        aria-label="Bundle files"
        className="flex items-center gap-1 overflow-x-auto border-b border-border pb-1"
      >
        {bundle.files.map((file, index) => {
          const selected = index === safeIndex;
          const img = isSafeImageEntry(file);
          return (
            <button
              key={`${file.name}-${index}`}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setActiveIndex(index)}
              className={
                selected
                  ? "inline-flex h-9 shrink-0 items-center gap-1.5 border-b-2 border-accent px-3 font-mono text-xs font-medium text-text"
                  : "inline-flex h-9 shrink-0 items-center gap-1.5 border-b-2 border-transparent px-3 font-mono text-xs text-muted-foreground hover:text-text"
              }
            >
              {img ? (
                <ImageIcon className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
              ) : (
                <FileCode2 className="h-3.5 w-3.5 opacity-70" aria-hidden="true" />
              )}
              <span>{file.name}</span>
            </button>
          );
        })}
        <div className="ml-auto flex shrink-0 items-center gap-1 pl-2">
          {!isImage && (
            <button
              type="button"
              onClick={() => void handleCopyActiveFile()}
              className="inline-flex h-8 items-center gap-1.5 rounded px-2 font-mono text-xs text-muted-foreground hover:bg-muted hover:text-text"
              aria-label={`Copy ${activeFile.name}`}
            >
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              Copy file
            </button>
          )}
        </div>
      </div>

      {isImage && activeFile.mimeType ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 overflow-auto p-6">
          <div className="flex flex-wrap items-center gap-3 font-mono text-xs text-muted-foreground">
            <span className="text-text">{activeFile.name}</span>
            {activeFile.width && activeFile.height && (
              <span>
                {activeFile.width}×{activeFile.height}
              </span>
            )}
            {activeFile.exifScrubbed && (
              <span className="inline-flex items-center gap-1 rounded bg-accent/10 px-2 py-0.5 text-accent">
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                EXIF stripped
              </span>
            )}
            <button
              type="button"
              onClick={handleDownloadImage}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-text hover:bg-muted"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Download
            </button>
          </div>
          <img
            src={`data:${activeFile.mimeType};base64,${activeFile.content}`}
            alt={activeFile.name}
            className="max-h-[62vh] max-w-full rounded-md border border-border bg-surface object-contain"
          />
        </div>
      ) : isDiff ? (
        <DiffViewer
          content={activeFile.content}
          selectedRange={selectedRange}
          onSelectRange={onSelectRange}
          onCopyLineLink={onCopyLineLink}
        />
      ) : (
        <CodeLinesView
          content={activeFile.content}
          selectedRange={selectedRange}
          onSelectRange={onSelectRange}
          onCopyLineLink={onCopyLineLink}
        />
      )}
    </div>
  );
};
