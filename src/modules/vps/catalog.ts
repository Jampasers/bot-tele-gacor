import { VpsImageModel } from "../../database/models/index.js";

const defaults = [
  ["windows-server", "Windows Server 2012 R2", "https://windows.dankastur.com/win2012r2-bios.vhd.zst", "https://windows.dankastur.com/win2012r2-uefi.vhd.zst", 20000, 32, 2, 1],
  ["windows-server", "Windows Server 2016", "https://windows.dankastur.com/2016-bios.vhd.zst", "https://windows.dankastur.com/2016-uefi.vhdx.zst", 22000, 32, 2, 1],
  ["windows-server", "Windows Server 2019", "https://windows.dankastur.com/win2019-bios.vhd.zst", "https://windows.dankastur.com/win2019-uefi.vhd.zst", 25000, 32, 2, 1],
  ["windows-server", "Windows Server 2022", "https://windows.dankastur.com/2022-bios.vhd.zst", "https://windows.dankastur.com/2022-uefi.vhdx.zst", 30000, 64, 2, 1],
  ["windows-client", "Windows 10", "https://windows.dankastur.com/w10-bios.vhd.zst", "https://windows.dankastur.com/w10-uefi.vhdx.zst", 20000, 32, 2, 1],
  ["windows-client", "Windows 10 GS (Ghost Spectre)", "https://windows.dankastur.com/w10gs-bios.vhd.zst", "https://windows.dankastur.com/w10gs-uefi.vhdx.zst", 25000, 64, 2, 1],
  ["windows-client", "Windows 11", "https://windows.dankastur.com/w11-bios.vhd.zst", "https://windows.dankastur.com/w11-uefi.vhdx.zst", 25000, 64, 2, 1],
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
