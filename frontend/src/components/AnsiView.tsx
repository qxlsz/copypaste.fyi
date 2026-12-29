import { useMemo, type CSSProperties } from "react";

import { parseAnsi, type AnsiStyle } from "../lib/ansi";

interface AnsiViewProps {
  text: string;
  raw?: boolean;
  className?: string;
}

const toCss = (style: AnsiStyle): CSSProperties | undefined => {
  const css: CSSProperties = {};
  let hasAny = false;
  if (style.fg) {
    css.color = style.fg;
    hasAny = true;
  }
  if (style.bg) {
    css.backgroundColor = style.bg;
    hasAny = true;
  }
  if (style.bold) {
    css.fontWeight = 600;
    hasAny = true;
  }
  if (style.dim) {
    css.opacity = 0.68;
    hasAny = true;
  }
  if (style.italic) {
    css.fontStyle = "italic";
    hasAny = true;
  }
  if (style.underline) {
    css.textDecoration = "underline";
    hasAny = true;
  }
  return hasAny ? css : undefined;
};

/**
 * Strictly sanitized ANSI terminal output renderer.
 * Every segment is rendered as a React text child inside `<span>` — never HTML.
 */
export const AnsiView = ({ text, raw = false, className = "" }: AnsiViewProps) => {
  const segments = useMemo(() => (raw ? [] : parseAnsi(text)), [raw, text]);

  if (raw) {
    return (
      <pre
        className={`m-0 whitespace-pre-wrap break-words font-mono text-[13px] leading-6 text-text ${className}`}
      >
        {text}
      </pre>
    );
  }

  return (
    <pre
      className={`m-0 whitespace-pre-wrap break-words font-mono text-[13px] leading-6 text-text ${className}`}
    >
      {segments.map((segment, index) => {
        const style = toCss(segment.style);
        return style ? (
          <span key={index} style={style}>
            {segment.text}
          </span>
        ) : (
          <span key={index}>{segment.text}</span>
        );
      })}
    </pre>
  );
};
