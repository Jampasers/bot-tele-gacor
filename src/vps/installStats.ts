import { VpsImageModel } from "../database/models/index.js";

export interface AverageDurationState {
  avgInstallDurationMs: number;
  installDurationCount: number;
}

/**
 * Computes the exact running average without storing per-install history:
 *   newAvg = (currentAvg * currentCount + newDurationMs) / (currentCount + 1)
 */
export function computeNextAverageDuration(
  currentAvgMs: number | undefined,
  currentCount: number | undefined,
  newDurationMs: number,
): AverageDurationState {
  const safeCurrentAvg = typeof currentAvgMs === "number" && Number.isFinite(currentAvgMs) && currentAvgMs > 0
    ? currentAvgMs
    : 0;
  const safeCurrentCount = typeof currentCount === "number" && Number.isFinite(currentCount) && currentCount > 0
    ? Math.floor(currentCount)
    : 0;
  if (!Number.isFinite(newDurationMs) || newDurationMs <= 0) {
    return {
      avgInstallDurationMs: Math.round(safeCurrentAvg),
      installDurationCount: safeCurrentCount,
    };
  }
  const nextCount = safeCurrentCount + 1;
  const nextAvg = Math.round((safeCurrentAvg * safeCurrentCount + newDurationMs) / nextCount);
  return {
    avgInstallDurationMs: nextAvg,
    installDurationCount: nextCount,
  };
}

/**
 * Atomically updates a VpsImage's running average install duration in MongoDB
 * using only the stored average and sample count (no history array stored).
 */
export async function recordImageInstallDuration(imageId: unknown, durationMs: number): Promise<void> {
  if (!imageId || !Number.isFinite(durationMs) || durationMs < 1_000) return;
  const safeDurationMs = Math.round(durationMs);
  await VpsImageModel.updateOne(
    { _id: imageId },
    [
      {
        $set: {
          _prevAvg: {
            $cond: [
              { $gt: [{ $ifNull: ["$avgInstallDurationMs", 0] }, 0] },
              { $ifNull: ["$avgInstallDurationMs", 0] },
              0,
            ],
          },
          _prevCount: {
            $cond: [
              { $gt: [{ $ifNull: ["$installDurationCount", 0] }, 0] },
              { $ifNull: ["$installDurationCount", 0] },
              0,
            ],
          },
        },
      },
      {
        $set: {
          avgInstallDurationMs: {
            $round: [
              {
                $divide: [
                  { $add: [{ $multiply: ["$_prevAvg", "$_prevCount"] }, safeDurationMs] },
                  { $add: ["$_prevCount", 1] },
                ],
              },
              0,
            ],
          },
          installDurationCount: { $add: ["$_prevCount", 1] },
        },
      },
      { $unset: ["_prevAvg", "_prevCount"] },
    ],
  );
}

export function formatInstallDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return hours + " jam " + minutes + " menit " + seconds + " detik";
  if (minutes > 0) return minutes + " menit " + seconds + " detik";
  return seconds + " detik";
}

export function formatAverageDurationLabel(avgMs?: number, count?: number): string {
  if (!count || count <= 0 || !avgMs || !Number.isFinite(avgMs) || avgMs <= 0) {
    return "Belum ada data";
  }
  return "~" + formatInstallDuration(avgMs) + " (" + count + "x install)";
}

export function formatVpsCatalogAverages(
  images: ReadonlyArray<{ name: string; avgInstallDurationMs?: number; installDurationCount?: number }>,
): string {
  if (!images.length) return "";
  let totalWeightedMs = 0;
  let totalCount = 0;
  const lines = images.map((image) => {
    const count = image.installDurationCount ?? 0;
    const avgMs = image.avgInstallDurationMs ?? 0;
    if (count > 0 && avgMs > 0) {
      totalWeightedMs += avgMs * count;
      totalCount += count;
      return "• " + image.name + ": <b>~" + formatInstallDuration(avgMs) + "</b> (" + count + "x)";
    }
    return "• " + image.name + ": belum ada data";
  });

  const overallLine = totalCount > 0
    ? "⏱️ <b>Rata-rata waktu selesai:</b> ~" + formatInstallDuration(totalWeightedMs / totalCount) + " (" + totalCount + "x install)\n"
    : "⏱️ <b>Rata-rata waktu selesai:</b> belum ada data\n";

  return overallLine + lines.join("\n");
}
