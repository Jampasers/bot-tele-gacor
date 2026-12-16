import { BotConfigModel } from "../database/models/index.js";

export interface VpsInstallerSettings {
  globalPrice: number | null;
  globalWallpaperUrl: string;
  globalWallpaperFileId: string;
  globalWallpaperFilename: string;
}

export async function loadVpsInstallerSettings(): Promise<VpsInstallerSettings> {
  const config = await BotConfigModel.findOne()
    .select("vpsInstallerPrice vpsGlobalWallpaperUrl vpsGlobalWallpaperFileId vpsGlobalWallpaperFilename")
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

  const globalWallpaperFileId = typeof config?.vpsGlobalWallpaperFileId === "string"
    ? config.vpsGlobalWallpaperFileId.trim()
    : "";
  const globalWallpaperFilename = typeof config?.vpsGlobalWallpaperFilename === "string"
    ? config.vpsGlobalWallpaperFilename.trim()
    : "";

  return { globalPrice, globalWallpaperUrl, globalWallpaperFileId, globalWallpaperFilename };
}

export function resolveVpsWallpaperFileId(globalWallpaperFileId: string): string | undefined {
  const fileId = globalWallpaperFileId.trim();
  return fileId || undefined;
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
