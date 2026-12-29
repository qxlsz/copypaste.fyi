import "@testing-library/jest-dom/vitest";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AnsiView } from "../../components/AnsiView";
import { parseAnsi, stripAnsi } from "../ansi";

describe("ANSI parser & sanitizer", () => {
  it("parses SGR colors and attributes into safe segments", () => {
    const input = "\x1b[1;32mPASS\x1b[0m \x1b[31mFAIL\x1b[0m";
    const segments = parseAnsi(input);
    expect(segments).toHaveLength(3);
    expect(segments[0]).toMatchObject({ text: "PASS", style: { bold: true } });
    expect(segments[0].style.fg).toBeDefined();
    expect(segments[1]).toEqual({ text: " ", style: {} });
    expect(segments[2].text).toBe("FAIL");
    expect(stripAnsi(input)).toBe("PASS FAIL");
  });

  it("strips OSC title / hyperlink escapes and non-SGR CSI control sequences", () => {
    const input = "\x1b]0;evil-title\x07\x1b[2Jhello\x1b]8;;javascript:alert(1)\x1b\\world\x1b]8;;\x1b\\";
    expect(stripAnsi(input)).toBe("helloworld");
    const segments = parseAnsi(input);
    expect(segments.map((s) => s.text).join("")).toBe("helloworld");
  });

  it("escapes malicious HTML/script payloads inside ANSI sequences without executing DOM injection", () => {
    const payload = '\x1b[32m<script>window.__xss=1</script><img src=x onerror="alert(1)">\x1b[0m';
    const { container } = render(<AnsiView text={payload} />);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe('<script>window.__xss=1</script><img src=x onerror="alert(1)">');
  });
});
