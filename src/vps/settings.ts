import { BotConfigModel } from "../database/models/index.js";

export interface VpsInstallerSettings {
  globalPrice: number | null;
  globalWallpaperUrl: string;
}

export async function loadVpsInstallerSettings(): Promise<VpsInstallerSettings> {
  const config = await BotConfigModel.findOne()
    .select("vpsInstallerPrice vpsGlobalWallpaperUrl")
    .lean();

  const candidate = config?.vpsInstallerPrice;
  const globalPrice =
    typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0
      ? candidate
      : null;
  const globalWallpaperUrl =
    typeof config?.vpsGlobalWallpaperUrl === "string"
      ? config.vpsGlobalWallpaperUrl.trim()
      : "";

  return { globalPrice, globalWallpaperUrl };
}

export function resolveVpsInstallerPrice(imageFallbackPrice: number, globalPrice: number | null): number {
  return globalPrice ?? imageFallbackPrice;
}

/**
 * A configured global wallpaper always wins. When it is unset, retain the
 * historical per-image wallpaper as a backwards-compatible fallback.
 */
export function resolveVpsWallpaperUrl(
  globalWallpaperUrl: string,
  imageFallbackUrl?: string | null,
): string | undefined {
  const globalUrl = globalWallpaperUrl.trim();
  if (globalUrl) return globalUrl;
  const fallbackUrl = imageFallbackUrl?.trim();
  return fallbackUrl || undefined;
}
