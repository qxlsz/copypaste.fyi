import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";

import { BrandMark } from "../BrandMark";

describe("BrandMark", () => {
  it("renders a decorative monogram in the surrounding text color", () => {
    const { container } = render(<BrandMark />);
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("viewBox")).toBe("0 0 29 29");
    expect(svg?.querySelector("path")?.getAttribute("stroke")).toBe("currentColor");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
  });
});
