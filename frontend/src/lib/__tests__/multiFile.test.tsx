import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { MultiFileViewer } from "../../components/MultiFileViewer";
import {
  BUNDLE_MEDIA_TYPE,
  parseMultiFileBundle,
  serializeMultiFileBundle,
} from "../multiFile";

describe("Multi-file bundle codec & viewer", () => {
  it("round-trips a multi-file text bundle and rejects SVG base64 images", () => {
    const raw = serializeMultiFileBundle([
      { name: "main.rs", format: "rust", content: "fn main() {}\n" },
      { name: "README.md", format: "markdown", content: "# Hello\n" },
    ]);
    const parsed = parseMultiFileBundle(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.mediaType).toBe(BUNDLE_MEDIA_TYPE);
    expect(parsed?.files).toHaveLength(2);

    const maliciousSvg = JSON.stringify({
      mediaType: BUNDLE_MEDIA_TYPE,
      version: 1,
      files: [
        {
          name: "xss.svg",
          mimeType: "image/svg+xml",
          encoding: "base64",
          content: btoa("<svg onload=alert(1)/>"),
        },
      ],
    });
    expect(parseMultiFileBundle(maliciousSvg)).toBeNull();
  });

  it("switches file tabs cleanly and renders selected file content", () => {
    const bundle = parseMultiFileBundle(
      serializeMultiFileBundle([
        { name: "alpha.ts", format: "typescript", content: "export const a = 1;\n" },
        { name: "beta.py", format: "python", content: "def beta():\n    return 2\n" },
      ]),
    )!;

    render(
      <MultiFileViewer bundle={bundle} selectedRange={null} onSelectRange={vi.fn()} />,
    );

    expect(screen.getByText("export const a = 1;")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: /beta\.py/ }));
    expect(screen.getByText("def beta():")).toBeInTheDocument();
  });
});
