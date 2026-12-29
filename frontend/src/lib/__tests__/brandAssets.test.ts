import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../../../public");

describe("brand mark assets", () => {
  it.each(["copypaste.svg", "copypaste-light.svg", "copypaste-dark.svg", "apple-touch-icon.svg"])(
    "%s uses the cp monogram",
    (name) => {
      const svg = readFileSync(join(publicDir, name), "utf8");
      expect(svg).toContain("<svg");
      expect(svg).toContain('aria-label="copypaste.fyi"');
      expect(svg).toContain('d="M12 7H9a6 6 0 0 0 0 12h3M16 24V7h4a6 6 0 0 1 0 12h-4"');
    },
  );

  it("light and dark marks use opposite ink", () => {
    const light = readFileSync(join(publicDir, "copypaste-light.svg"), "utf8");
    const dark = readFileSync(join(publicDir, "copypaste-dark.svg"), "utf8");
    expect(light).toContain("#1c1d20");
    expect(dark).toContain("#eff0f2");
    expect(light).not.toContain("#eff0f2");
  });
});
