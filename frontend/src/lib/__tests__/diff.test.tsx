import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { DiffViewer } from "../../components/DiffViewer";
import { isUnifiedDiff, parseUnifiedDiff } from "../diff";

const SAMPLE_DIFF = [
  "diff --git a/src/app.ts b/src/app.ts",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,3 +1,4 @@",
  " const greeting = 'hello';",
  "-console.log(greeting);",
  "+console.log('<script>alert(1)</script>');",
  "+console.log('<img src=x onerror=alert(2)>');",
].join("\n");

describe("Unified diff detection & safe rendering", () => {
  it("detects unified diffs and ignores plain text", () => {
    expect(isUnifiedDiff(SAMPLE_DIFF)).toBe(true);
    expect(isUnifiedDiff("just some plain text\nwith multiple lines\n")).toBe(false);
  });

  it("parses file headers, additions, deletions, and line numbers", () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    expect(files).toHaveLength(1);
    expect(files[0].displayPath).toBe("src/app.ts");
    expect(files[0].additions).toBe(2);
    expect(files[0].deletions).toBe(1);
  });

  it("renders diff lines safely without XSS execution and supports collapsible headers", () => {
    const onSelect = vi.fn();
    const { container } = render(
      <DiffViewer
        content={SAMPLE_DIFF}
        selectedRange={{ start: 7, end: 8 }}
        onSelectRange={onSelect}
      />,
    );

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("+console.log('<script>alert(1)</script>');")).toBeInTheDocument();
    expect(container.querySelector('[data-line="7"]')).toHaveAttribute("data-highlighted", "true");
    expect(container.querySelector('[data-line="8"]')).toHaveAttribute("data-highlighted", "true");

    // Collapsing the file hides diff lines.
    const toggle = screen.getByRole("button", { name: /src\/app\.ts/ });
    fireEvent.click(toggle);
    expect(screen.queryByText("+console.log('<script>alert(1)</script>');")).toBeNull();
  });
});
