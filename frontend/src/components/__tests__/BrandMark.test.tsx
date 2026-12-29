import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";

import { BrandMark } from "../BrandMark";

describe("BrandMark", () => {
  it("uses theme colors for both sheets", () => {
    const { container } = render(<BrandMark />);
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("viewBox")).toBe("0 0 36 36");
    expect(svg?.querySelector("rect")?.getAttribute("stroke")).toBe("currentColor");
    expect(svg?.querySelector("path")?.getAttribute("fill")).toBe("var(--color-accent)");
  });
});
