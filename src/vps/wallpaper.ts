import { Buffer } from "node:buffer";

export const MAX_GLOBAL_WALLPAPER_BYTES = 10 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function isPngBuffer(value: Uint8Array): boolean {
  return value.byteLength >= PNG_SIGNATURE.length && Buffer.from(value).subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

interface TelegramGetFileResponse {
  ok?: boolean;
  description?: string;
  result?: {
    file_path?: string;
    file_size?: number;
  };
}

export async function downloadTelegramPng(fileId: string, botToken: string): Promise<Buffer> {
  if (!fileId.trim()) throw new Error("Telegram wallpaper file ID is empty.");
  if (!botToken.trim()) throw new Error("BOT_TOKEN is not configured; cannot download Telegram wallpaper.");

  const getFileResponse = await fetch(
    "https://api.telegram.org/bot" + botToken + "/getFile?file_id=" + encodeURIComponent(fileId),
    { signal: AbortSignal.timeout(20_000) },
  );
  if (!getFileResponse.ok) throw new Error("Telegram getFile failed with HTTP " + getFileResponse.status + ".");
  const getFilePayload = await getFileResponse.json() as TelegramGetFileResponse;
  const filePath = getFilePayload.result?.file_path;
  if (!getFilePayload.ok || !filePath) {
    throw new Error(getFilePayload.description || "Telegram did not return a wallpaper file path.");
  }

  const announcedSize = getFilePayload.result?.file_size;
  if (typeof announcedSize === "number" && announcedSize > MAX_GLOBAL_WALLPAPER_BYTES) {
    throw new Error("Global wallpaper PNG exceeds the 10 MB limit.");
  }

  const downloadUrl = "https://api.telegram.org/file/bot" + botToken + "/" + encodeURI(filePath);
  const downloadResponse = await fetch(downloadUrl, { signal: AbortSignal.timeout(30_000) });
  if (!downloadResponse.ok) throw new Error("Telegram wallpaper download failed with HTTP " + downloadResponse.status + ".");

  const contentLength = Number(downloadResponse.headers.get("content-length") || 0);
  if (contentLength > MAX_GLOBAL_WALLPAPER_BYTES) {
    throw new Error("Global wallpaper PNG exceeds the 10 MB limit.");
  }

  const bytes = Buffer.from(await downloadResponse.arrayBuffer());
  if (bytes.length > MAX_GLOBAL_WALLPAPER_BYTES) {
    throw new Error("Global wallpaper PNG exceeds the 10 MB limit.");
  }
  if (!isPngBuffer(bytes)) {
    throw new Error("Uploaded wallpaper is not a valid PNG file.");
  }
  return bytes;
}
