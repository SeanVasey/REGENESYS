import { describe, it, expect } from "vitest";
import { targetSize, prepareImageForApi, MAX_LONG_SIDE, MAX_SHORT_SIDE } from "../lib/images.js";

describe("targetSize", () => {
  it("leaves small images alone", () => {
    expect(targetSize(640, 480)).toEqual({ width: 640, height: 480, scale: 1 });
  });

  it("matches OpenAI's high-detail downscale (768px short side)", () => {
    const { width, height } = targetSize(4000, 3000);
    expect(height).toBe(MAX_SHORT_SIDE);
    expect(width).toBe(1024);
  });

  it("caps very wide images at the long-side limit", () => {
    const { width, height } = targetSize(10000, 1000);
    expect(width).toBe(MAX_LONG_SIDE);
    expect(height).toBe(205);
  });
});

describe("prepareImageForApi", () => {
  it("returns the original data URL when the browser cannot draw (jsdom)", async () => {
    const src = "data:image/png;base64,iVBORw0KGgo=";
    await expect(prepareImageForApi(src)).resolves.toBe(src);
  });
});
