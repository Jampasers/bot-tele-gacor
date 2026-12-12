import { VpsImageModel } from "../database/models/index.js";

const defaults = [
  ["windows-server", "Windows Server 2012 R2", "https://dl.lamp.sh/vhd/en_win2012r2.xz", "https://dl.lamp.sh/vhd/en_win2012r2_uefi.xz", 20000, 32, 2, 1],
  ["windows-server", "Windows Server 2016", "https://dl.lamp.sh/vhd/en_win2016.xz", "https://dl.lamp.sh/vhd/en_win2016_uefi.xz", 22000, 32, 2, 1],
  ["windows-server", "Windows Server 2019", "https://dl.lamp.sh/vhd/en_win2019.xz", "https://dl.lamp.sh/vhd/en_win2019_uefi.xz", 25000, 32, 2, 1],
  ["windows-server", "Windows Server 2022", "https://dl.lamp.sh/vhd/en-us_win2022.xz", "https://dl.lamp.sh/vhd/en-us_win2022_uefi.xz", 30000, 64, 2, 1],
  ["windows-client", "Windows 10", "https://dl.lamp.sh/vhd/en-us_windows10_ltsc.xz", "https://dl.lamp.sh/vhd/en-us_win10_ltsc_uefi.xz", 20000, 32, 2, 1],
  ["windows-client", "Windows 10 GS (Ghost Spectre)", "https://windows.dankastur.com/w10gs-bios.vhd.zst", "https://windows.dankastur.com/w10gs-uefi.vhdx.zst", 25000, 64, 2, 1],
  ["windows-client", "Windows 11", "https://dl.lamp.sh/vhd/en-us_win11_ltsc.xz", "https://dl.lamp.sh/vhd/en-us_win11_ltsc_uefi.xz", 25000, 64, 2, 1],
  ["windows-client", "Windows 11 GS (Ghost Spectre)", "https://windows.dankastur.com/w11gs-bios.vhd.zst", "https://windows.dankastur.com/w11gs-uefi.vhdx.zst", 30000, 64, 2, 1],
] as const;

export async function seedVpsImages(): Promise<void> {
  for (const [category, name, biosUrl, uefiUrl, price, minStorageGB, minRamGB, minCpuCores] of defaults) {
    await VpsImageModel.updateOne(
      { $or: [{ name }, ...(biosUrl ? [{ biosUrl }] : []), ...(uefiUrl ? [{ uefiUrl }] : [])] },
      { $set: { category, name, biosUrl, uefiUrl, minStorageGB, minRamGB, minCpuCores, architecture: "x64", isActive: true }, $setOnInsert: { price } },
      { upsert: true },
    );
  }

  // Remove the old placeholder seed; GS images are the actual Ghost Spectre entries above.
  await VpsImageModel.deleteOne({ name: "Ghost Spectre Windows", category: "ghost-spectre" });
}
