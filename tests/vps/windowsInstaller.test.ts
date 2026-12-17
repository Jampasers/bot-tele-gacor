import { describe, expect, it } from "vitest";
import {
  generatePassword,
  launchWindows,
  registerOs,
  scheduleInstallerReboot,
  selectWindowsImage,
} from "../../src/vps/windowsInstaller.js";

describe("bot-tele Windows installer compatibility", () => {
  it("generates a strong Administrator password", () => {
    const password = generatePassword();
    expect(password).toHaveLength(24);
    expect(password).toMatch(/[A-Z]/);
    expect(password).toMatch(/[a-z]/);
    expect(password).toMatch(/[0-9]/);
    expect(password).toMatch(/[^A-Za-z0-9]/);
  });

  it("checks the selected Windows image from the VPS before installation", async () => {
    let remoteScript = "";
    const image = await selectWindowsImage({
      ip: "192.0.2.10",
      password: "source-password",
      username: "root",
      candidates: ["https://images.example.test/windows-uefi.xz"],
    }, undefined, {
      ssh: async (input) => {
        remoteScript = input.stdin ?? "";
        return { code: 0, output: "__VPS_IMAGE_OK__:1" };
      },
    });
    expect(image).toBe("https://images.example.test/windows-uefi.xz");
    expect(remoteScript).toContain("curl --silent --show-error");
    expect(remoteScript).toContain("__VPS_IMAGE_OK__");
  });

  it("prepares Windows through the same pinned reinstall and LocalGPO bootstrap", async () => {
    registerOs({ key: "test-windows", name: "Windows test image", family: "windows", image: "ubuntu-24-04-x64" });
    let remoteScript = "";
    const result = await launchWindows({
      ip: "192.0.2.10",
      password: "source-password",
      windowsPassword: "MockWindowsPassword123!",
      os: "test-windows",
      orderId: "test-order-123",
      bootMode: "efi",
      imageUrl: "https://images.example.test/windows-uefi.xz",
      targetDisk: "/dev/vda",
    }, undefined, {
      ssh: async (input) => {
        remoteScript = input.stdin ?? "";
        return { code: 0, output: "__VPS_PREPARED__" };
      },
    });
    expect(result.state).toBe("prepared");
    expect(remoteScript).toContain("b28a76a0cbe90c94910c0f9153143c6cc5b3530e");
    expect(remoteScript).toContain("windows-set-admin-password.ps1");
    expect(remoteScript).toContain("windows-fix-rdp.bat");
    expect(remoteScript).toContain("xz -T");
    expect(remoteScript).toContain("zstd -T");
    expect(remoteScript).toContain("PY_DANKA_FILE_TYPE");
    expect(remoteScript).toContain('replacement = anchor + "\\n"');
    expect(remoteScript).toContain("Expected exactly one Zstandard rule in fix_file_type()");
    expect(remoteScript).not.toContain('sed -i "/-e');
    expect(remoteScript).toContain("Microsoft Disk Image");
    expect(remoteScript).toContain("s/^Microsoft Disk Image/raw/i");
    expect(remoteScript).toContain("*.vhd.zst|*.vhdx.zst|*.vhd|*.vhdx");
    expect(remoteScript).toContain("qemu-img info --output=json");
    expect(remoteScript).toContain("qemu-img convert -p -W -S 4M -m 2 -f");
    expect(remoteScript).toContain('_danka_vhd_path="/reinstall-tmp/danka-windows-source.vdisk"');
    expect(remoteScript).toContain('wget "$img" -O "$_danka_vhd_zst"');
    expect(remoteScript).toContain('zstd -T1 -M128MiB -d -c');
    expect(remoteScript).toContain('zstd -lv');
    expect(remoteScript).toContain('Installer staging storage is too small for the decompressed Windows VHD/VHDX');
    expect(remoteScript).toContain("Windows VHD/VHDX conversion complete");
    expect(remoteScript).toContain("bs=4M");
    expect(remoteScript).toContain("set -o pipefail");
    expect(remoteScript).toContain('return "\\n".join(lines) + "\\n"');
    expect(remoteScript).toContain("[DANKA_TIMING] image_stream_write_finished");
    expect(remoteScript).toContain("LocalGPO");
    expect(remoteScript).toContain('"SyncForegroundPolicy"=dword:00000000');
    expect(remoteScript).toContain("Cloud-init was already covered by VPS preflight");
    expect(remoteScript).not.toContain("cloud-init status --wait");
    expect(remoteScript).toContain("Image reachability was already validated by selectWindowsImage()");
    expect(remoteScript).not.toContain("__VPS_IMAGE_UNREACHABLE__");
    expect(remoteScript).toContain("windows-rdp-register-task.bat");
    expect(remoteScript).toContain("schtasks /Create /TN \"DankaRdpBootstrap\" /SC ONSTART");
    expect(remoteScript).toContain("schtasks /Run /TN \"DankaRdpBootstrap\"");
    expect(remoteScript).toContain("SetupComplete RDP task trigger registered");
    expect(remoteScript).toContain("[\\%s\\Services\\Schedule]");
    expect(remoteScript).toContain("[\\%s\\Services\\gpsvc]");
    expect(remoteScript).toContain("[\\%s\\Services\\MpsSvc]");
    expect(remoteScript).toContain("[\\%s\\Services\\Dhcp]");
    expect(remoteScript).toContain("[\\%s\\Services\\NlaSvc]");
    expect(remoteScript).toContain("[\\%s\\Services\\TermService\\StartOverride]");
    expect(remoteScript).toContain('"0"=dword:00000002');
    expect(remoteScript).toContain("Danka first-boot bootstrap starting directly from SetupComplete.");
    expect(remoteScript).toContain("System32/termsrv.dll");
    expect(remoteScript).toContain("Ghost Spectre Compact/normal build");
    expect(remoteScript).toContain('if exist "%SystemDrive%\\windows-fix-rdp.bat" call "%SystemDrive%\\windows-fix-rdp.bat"');
    expect(remoteScript).toMatch(/\nrdp_task_bat_code = r'''/);
    expect(remoteScript).toMatch(/\nsetup_complete_bootstrap_code = r'''/);
    expect(remoteScript).not.toMatch(/\n    (?:rdp_task_bat_code|setup_complete_bootstrap_code) = r'''/);
    expect(remoteScript).not.toContain('"Script"="C:\\\\windows-fix-rdp.bat"');
    expect(remoteScript).toContain("bot-tele-password-ready");
    expect(remoteScript).toContain("--target-disk '/dev/vda'");
    const password = "MockWindowsPassword123!";
    expect(remoteScript).toContain("--password '" + password + "'");
    const remoteScriptWithoutInstallerArgument = remoteScript.replace("--password '" + password + "'", "");
    expect(remoteScriptWithoutInstallerArgument).not.toContain(password);
    const encodedPassword = Buffer.from(password, "utf8").toString("base64");
    expect(remoteScript).toContain("FromBase64String('" + encodedPassword + "')");
  });

  it("schedules one guarded reboot only after preparation is complete", async () => {
    let remoteScript = "";
    const result = await scheduleInstallerReboot({
      ip: "192.0.2.10",
      password: "source-password",
      username: "root",
      orderId: "test-order-123",
    }, undefined, {
      ssh: async (input) => {
        remoteScript = input.stdin ?? "";
        return { code: 0, output: "__VPS_REBOOT_SCHEDULED__" };
      },
      tcp: async () => false,
    });
    expect(result).toBe("scheduled");
    expect(remoteScript).toContain("test -f");
    expect(remoteScript).toContain("reboot-requested");
    expect(remoteScript).toContain("reboot");
  });
});
