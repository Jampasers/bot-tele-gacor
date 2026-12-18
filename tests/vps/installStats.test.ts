import { describe, expect, it } from "vitest";
import {
  computeNextAverageDuration,
  formatAverageDurationLabel,
  formatInstallDuration,
  formatVpsCatalogAverages,
} from "../../src/vps/installStats.js";

describe("VPS install average duration stats", () => {
  it("computes incremental running average without storing history", () => {
    // Install #1: 10 minutes
    const first = computeNextAverageDuration(0, 0, 10 * 60_000);
    expect(first).toEqual({ avgInstallDurationMs: 600_000, installDurationCount: 1 });

    // Install #2: 4 minutes -> average drops to 7 minutes
    const second = computeNextAverageDuration(first.avgInstallDurationMs, first.installDurationCount, 4 * 60_000);
    expect(second).toEqual({ avgInstallDurationMs: 420_000, installDurationCount: 2 });

    // Install #3: 4 minutes -> average drops to 6 minutes
    const third = computeNextAverageDuration(second.avgInstallDurationMs, second.installDurationCount, 4 * 60_000);
    expect(third).toEqual({ avgInstallDurationMs: 360_000, installDurationCount: 3 });

    // Install #4: 14 minutes -> average rises to 8 minutes
    const fourth = computeNextAverageDuration(third.avgInstallDurationMs, third.installDurationCount, 14 * 60_000);
    expect(fourth).toEqual({ avgInstallDurationMs: 480_000, installDurationCount: 4 });
  });

  it("ignores non-positive or invalid new durations", () => {
    expect(computeNextAverageDuration(600_000, 2, 0)).toEqual({
      avgInstallDurationMs: 600_000,
      installDurationCount: 2,
    });
    expect(computeNextAverageDuration(undefined, undefined, -5000)).toEqual({
      avgInstallDurationMs: 0,
      installDurationCount: 0,
    });
  });

  it("formats durations and catalog summary cleanly", () => {
    expect(formatInstallDuration(420_000)).toBe("7 menit 0 detik");
    expect(formatInstallDuration(3_725_000)).toBe("1 jam 2 menit 5 detik");
    expect(formatAverageDurationLabel(0, 0)).toBe("Belum ada data");
    expect(formatAverageDurationLabel(420_000, 2)).toBe("~7 menit 0 detik (2x install)");

    const summary = formatVpsCatalogAverages([
      { name: "Windows Server 2012 R2", avgInstallDurationMs: 420_000, installDurationCount: 2 },
      { name: "Windows 11", avgInstallDurationMs: 0, installDurationCount: 0 },
    ]);
    expect(summary).toContain("Rata-rata waktu selesai:</b> ~7 menit 0 detik (2x install)");
    expect(summary).toContain("• Windows Server 2012 R2: <b>~7 menit 0 detik</b> (2x)");
    expect(summary).toContain("• Windows 11: belum ada data");
  });
});
