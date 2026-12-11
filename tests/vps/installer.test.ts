import { describe, expect, it } from "vitest";
import {
  checkImageCompatibility,
  imageForFirmware,
  ramMeetsMinimum,
  type VpsPreflight,
} from "../../src/vps/installer.js";

const preflight: VpsPreflight = {
  firmware: "bios",
  diskBytes: 50 * 1024 ** 3,
  ramBytes: 2 * 1024 ** 3,
  cpuCores: 2,
  architecture: "x86_64",
  region: "sgp1",
  rootDisk: "/dev/vda",
  directDisk: true,
  toolsReady: true,
};

const image = {
  minStorageGB: 32,
  minRamGB: 2,
  minCpuCores: 1,
  architecture: "x64",
  biosUrl: "https://windows.example.test/w10-bios.vhd.zst",
  uefiUrl: "https://windows.example.test/w10-uefi.vhdx.zst",
};

describe("VPS installer compatibility", () => {
  it("selects the image URL matching detected firmware", () => {
    expect(imageForFirmware(image, "bios")).toBe(image.biosUrl);
    expect(imageForFirmware(image, "uefi")).toBe(image.uefiUrl);
  });

  it("rejects a non-HTTP(S) image URL", () => {
    expect(() => imageForFirmware({ ...image, uefiUrl: "file:///tmp/image.vhdx" }, "uefi"))
      .toThrow("Image URL for detected firmware is not configured");
  });

  it("allows the expected 10% hypervisor-reserved RAM margin", () => {
    expect(ramMeetsMinimum(2 * 1024 ** 3 * 0.9, 2)).toBe(true);
    expect(ramMeetsMinimum(2 * 1024 ** 3 * 0.89, 2)).toBe(false);
  });

  it("accepts a compatible image", () => {
    expect(checkImageCompatibility(image, preflight)).toEqual([]);
  });

  it("reports storage, RAM, CPU, firmware URL and architecture mismatches", () => {
    const failures = checkImageCompatibility(
      { ...image, minStorageGB: 64, minRamGB: 4, minCpuCores: 4, architecture: "arm64", biosUrl: "" },
      preflight,
    );
    expect(failures).toEqual(expect.arrayContaining([
      "Image URL untuk firmware terdeteksi belum dikonfigurasi.",
      "Storage is below image requirement.",
      "RAM is below image requirement (allowing 10% for system-reserved memory).",
      "CPU cores are below image requirement.",
      "CPU architecture is incompatible.",
    ]));
  });
});
