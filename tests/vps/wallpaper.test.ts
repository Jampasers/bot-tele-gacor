import { describe, expect, it } from "vitest";
import { isPngBuffer, MAX_GLOBAL_WALLPAPER_BYTES } from "../../src/vps/wallpaper.js";

describe("global wallpaper PNG validation", () => {
  it("accepts the PNG file signature", () => {
    const validPng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
    expect(isPngBuffer(validPng)).toBe(true);
  });

  it("rejects JPEG and arbitrary binary data", () => {
    expect(isPngBuffer(Buffer.from([255, 216, 255, 224, 0, 16]))).toBe(false);
    expect(isPngBuffer(Buffer.from("not a png"))).toBe(false);
  });

  it("sets a bounded global upload size", () => {
    expect(MAX_GLOBAL_WALLPAPER_BYTES).toBe(10 * 1024 * 1024);
  });
});
