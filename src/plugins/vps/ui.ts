import type { VpsImageRecord } from "../../database/models/index.js";
import { ramMeetsMinimum, type VpsPreflight } from "../../vps/installer.js";

export function formatVpsPreflight(image: Pick<VpsImageRecord, "name" | "minStorageGB" | "minRamGB" | "minCpuCores" | "architecture">, p: VpsPreflight, failures: string[]): string {
  return [
    "🔍 <b>VPS PREFLIGHT</b>",
    "━━━━━━━━━━━━━━━━━━━━",
    "",
    "Image: <b>" + image.name + "</b>",
    "Firmware: <b>" + p.firmware.toUpperCase() + "</b> (otomatis)",
    "Disk: " + (p.diskBytes / 1024 ** 3).toFixed(1) + " GB · min " + image.minStorageGB + " GB " + (p.diskBytes >= image.minStorageGB * 1024 ** 3 ? "✅" : "❌"),
    "RAM: " + (p.ramBytes / 1024 ** 3).toFixed(1) + " GB · min " + image.minRamGB + " GB " + (ramMeetsMinimum(p.ramBytes, image.minRamGB) ? "✅" : "❌"),
    "CPU: " + p.cpuCores + " core · min " + image.minCpuCores + " " + (p.cpuCores >= image.minCpuCores ? "✅" : "❌"),
    "Arch: " + p.architecture + " · " + image.architecture,
    "Direct disk: " + (p.directDisk ? "✅" : "❌"),
    "Tools: " + (p.toolsReady ? "✅" : "❌"),
    "",
    failures.length ? "❌ <b>INSTALLASI DIBLOKIR</b>\n" + failures.map((x) => "• " + x).join("\n") : "✅ <b>VPS KOMPATIBEL</b>",
  ].join("\n");
}
