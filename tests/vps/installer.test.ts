import { describe, expect, it } from "vitest";
import {
  checkImageCompatibility,
  imageForFirmware,
  parseInstallDiskProbe,
  parseHardwareProbe,
  parseInstallerImageStreamMarker,
  ramMeetsMinimum,
  type VpsPreflight,
} from "../../src/vps/installer.js";
import { formatRemoteCommandFailure, getRemoteCommandExitCode } from "../../src/vps/ssh.js";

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

describe("installer image stream timing markers", () => {
  it("parses image stream start and completion markers", () => {
    expect(parseInstallerImageStreamMarker("[DANKA_TIMING] image_stream_write_started=1797362760"))
      .toEqual({ type: "started" });
    expect(parseInstallerImageStreamMarker("[DANKA_TIMING] image_stream_write_finished=1797363455 elapsed_seconds=695"))
      .toEqual({ type: "finished", elapsedSeconds: 695 });
  });

  it("ignores unrelated or malformed installer log lines", () => {
    expect(parseInstallerImageStreamMarker("Windows boot started")).toBeNull();
    expect(parseInstallerImageStreamMarker("[DANKA_TIMING] image_stream_write_finished=abc elapsed_seconds=NaN")).toBeNull();
  });
});

describe("bot-tele style SSH preflight probes", () => {
  it("parses one verified root backing disk marker", () => {
    expect(parseInstallDiskProbe("__DANKA_INSTALL_DISK__:/dev/nvme0n1:107374182400:1\r\n")).toEqual({
      rootDisk: "/dev/nvme0n1",
      diskBytes: 100 * 1024 ** 3,
      directDisk: true,
    });
  });

  it("rejects missing or ambiguous root disk markers", () => {
    expect(() => parseInstallDiskProbe("")).toThrow("Root backing disk could not be identified safely");
    expect(() => parseInstallDiskProbe([
      "__DANKA_INSTALL_DISK__:/dev/sda:53687091200:1",
      "__DANKA_INSTALL_DISK__:/dev/sdb:53687091200:1",
    ].join("\n"))).toThrow("Root backing disk could not be identified safely");
  });

  it("parses BIOS/UEFI, virtualization, memory, CPU and architecture output", () => {
    expect(parseHardwareProbe([
      "__DANKA_BOOT_MODE__:uefi",
      "__DANKA_VIRTUALIZATION__:kvm",
      "__DANKA_HARDWARE__:2147483648:4:x86_64:sgp1:1",
    ].join("\n"))).toMatchObject({
      firmware: "uefi",
      ramBytes: 2 * 1024 ** 3,
      cpuCores: 4,
      architecture: "x86_64",
      region: "sgp1",
      toolsReady: true,
      virtualization: "kvm",
    });
  });

  it("rejects unsupported LXC and OpenVZ virtualization", () => {
    for (const virtualization of ["lxc", "openvz"]) {
      expect(() => parseHardwareProbe([
        "__DANKA_BOOT_MODE__:bios",
        "__DANKA_VIRTUALIZATION__:" + virtualization,
        "__DANKA_HARDWARE__:2147483648:2:x86_64::1",
      ].join("\n"))).toThrow("Windows DD installation requires KVM");
    }
  });
});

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


describe("SSH remote command diagnostics", () => {
  it("preserves the remote exit code and last command output", () => {
    const message = formatRemoteCommandFailure(127, "bash: reinstall.sh: command not found");
    expect(getRemoteCommandExitCode(message)).toBe(127);
    expect(message).toContain("bash: reinstall.sh: command not found");
  });

  it("does not mistake connection errors or timeouts for remote exit codes", () => {
    expect(getRemoteCommandExitCode("SSH remote command timed out after 900 seconds.")).toBeUndefined();
    expect(getRemoteCommandExitCode("SSH could not open a remote command channel.")).toBeUndefined();
  });
});
