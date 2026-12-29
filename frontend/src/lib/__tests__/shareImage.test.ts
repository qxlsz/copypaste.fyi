import { describe, expect, it, vi } from "vitest";

import QRCode from "qrcode";
import { pasteIdFromShareUrl, renderShareImage } from "../shareImage";

describe("pasteIdFromShareUrl", () => {
  it("reads the paste id from a share URL", () => {
    expect(pasteIdFromShareUrl("https://www.copypaste.fyi/p/teHQyof5Ku")).toBe("teHQyof5Ku");
  });

  it("falls back when the URL is not a paste", () => {
    expect(pasteIdFromShareUrl("not a url")).toBe("paste");
  });
});

it("encodes only the public URL into the saved image QR", async () => {
  const draw = vi.fn();
  const context = {
    fillRect: draw,
    save: draw,
    translate: draw,
    scale: draw,
    beginPath: draw,
    roundRect: draw,
    stroke: draw,
    fill: draw,
    restore: draw,
  };
  const canvas = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const qr = vi.spyOn(QRCode, "toDataURL").mockImplementation(() => {
    throw new Error("stop at QR");
  });
  try {
    const link = "https://example.test/p/sample";
    await expect(
      renderShareImage(link + "?token=fixture#key=fixture", {
        ink: "#000",
        paper: "#fff",
      }),
    ).rejects.toThrow("stop at QR");
    expect(qr).toHaveBeenCalledWith(link, expect.any(Object));
  } finally {
    canvas.mockRestore();
    qr.mockRestore();
  }
});
