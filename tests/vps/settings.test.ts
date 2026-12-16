import { describe, expect, it } from "vitest";
import {
  resolveVpsInstallerPrice,
  resolveVpsWallpaperUrl,
} from "../../src/vps/settings.js";

describe("VPS global installer settings", () => {
  it("uses the global installer price for every image when configured", () => {
    expect(resolveVpsInstallerPrice(15000, 25000)).toBe(25000);
    expect(resolveVpsInstallerPrice(50000, 25000)).toBe(25000);
  });

  it("keeps the image price as a backwards-compatible fallback", () => {
    expect(resolveVpsInstallerPrice(15000, null)).toBe(15000);
  });

  it("prefers the global wallpaper over a per-image wallpaper", () => {
    expect(
      resolveVpsWallpaperUrl("https://cdn.example.test/global.jpg", "https://cdn.example.test/image.jpg"),
    ).toBe("https://cdn.example.test/global.jpg");
  });

  it("uses a per-image wallpaper only when no global wallpaper is configured", () => {
    expect(resolveVpsWallpaperUrl("", "https://cdn.example.test/image.jpg"))
      .toBe("https://cdn.example.test/image.jpg");
    expect(resolveVpsWallpaperUrl("", "")).toBeUndefined();
  });
});
