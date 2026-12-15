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
    expect(remoteScript).toContain("6a0a2c9b3c678728fe63bc8bbb0ab82c86717830");
    expect(remoteScript).toContain("windows-set-admin-password.ps1");
    expect(remoteScript).toContain("windows-fix-rdp.bat");
    expect(remoteScript).toContain("windows-post-rdp-tuning.bat");
    const termServiceStart = remoteScript.indexOf("net start TermService");
    const rdpReadyMarker = remoteScript.indexOf('echo ready>"%SystemRoot%\\\\bot-tele-rdp-ready"');
    const backgroundTuning = remoteScript.indexOf('start "" /b "%ComSpec%"');
    expect(termServiceStart).toBeGreaterThanOrEqual(0);
    expect(rdpReadyMarker).toBeGreaterThan(termServiceStart);
    expect(backgroundTuning).toBeGreaterThan(rdpReadyMarker);
    expect(remoteScript).toContain("windows-post-rdp-tuning.bat");
    const termServiceStart = remoteScript.indexOf("net start TermService");
    const rdpReadyMarker = remoteScript.indexOf('echo ready>"%SystemRoot%\\\\bot-tele-rdp-ready"');
    const backgroundTuning = remoteScript.indexOf('start "" /b "%ComSpec%"');
    expect(termServiceStart).toBeGreaterThanOrEqual(0);
    expect(rdpReadyMarker).toBeGreaterThan(termServiceStart);
    expect(backgroundTuning).toBeGreaterThan(rdpReadyMarker);
    expect(remoteScript).toContain("xz -T");
    expect(remoteScript).toContain("zstd -T");
    expect(remoteScript).toContain("bs=4M");
    expect(remoteScript).toContain("set -o pipefail");
    expect(remoteScript).toContain('return "\\n".join(lines) + "\\n"');
    expect(remoteScript).toContain("[DANKA_TIMING] image_stream_write_finished");
    expect(remoteScript).toContain("LocalGPO");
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
    });
    expect(result).toBe("scheduled");
    expect(remoteScript).toContain("test -f");
    expect(remoteScript).toContain("reboot-requested");
    expect(remoteScript).toContain("reboot");
  });
});
