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
    expect(remoteScript).toContain("xz -T");
    expect(remoteScript).toContain("zstd -T");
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
    expect(remoteScript).toMatch(/\nrdp_task_bat_code = r'''/);
    expect(remoteScript).toMatch(/\nsetup_complete_bootstrap_code = r'''/);
    expect(remoteScript).not.toMatch(/\n    (?:rdp_task_bat_code|setup_complete_bootstrap_code) = r'''/);
    expect(remoteScript).not.toContain('"Script"="C:\\\\windows-fix-rdp.bat"');
    expect(remoteScript).toContain("bot-tele-password-ready");
    expect(remoteScript).toContain("bot-tele RDP service is running; continuing first-boot setup");
    expect(remoteScript).not.toContain("BOT_TELE_WAIT_SETUP");
    expect(remoteScript).toContain("BOT_TELE_RDP_TRY");
    const fixBatSection = remoteScript.slice(
      remoteScript.indexOf("EOF_RDP_FIX"),
      remoteScript.indexOf("EOF_RDP_TASK"),
    );
    expect(fixBatSection.indexOf("fDenyTSConnections") < fixBatSection.indexOf("windows-set-admin-password.bat")).toBe(true);
    expect(fixBatSection).toContain("call :BOT_TELE_APPLY_NETCONF");
    expect(fixBatSection).toContain("net accounts /lockoutthreshold:0");
    expect(remoteScript).toContain('if exist "%SystemDrive%\\windows-rdp-register-task.bat" call "%SystemDrive%\\windows-rdp-register-task.bat"');
    expect(remoteScript).toContain('/TR "cmd.exe /c %SystemDrive%\\windows-fix-rdp.bat"');
    expect(remoteScript).toContain("EOF_BOT_TELE_UNATTEND");
    expect(remoteScript).toContain('<settings pass="specialize">');
    expect(remoteScript).toContain('<settings pass="oobeSystem">');
    expect(remoteScript).toContain('<InputLocale>0409:00000409</InputLocale>');
    expect(remoteScript).toContain("<HideEULAPage>true</HideEULAPage>");
    expect(remoteScript).toContain("<HideLocalAccountScreen>true</HideLocalAccountScreen>");
    expect(remoteScript).toContain("<ProtectYourPC>3</ProtectYourPC>");
    expect(remoteScript).toContain("<SkipMachineOOBE>true</SkipMachineOOBE>");
    expect(remoteScript).toContain("<SkipUserOOBE>true</SkipUserOOBE>");
    expect(remoteScript).toContain('"UnattendFile"="C:\\\\Windows\\\\Panther\\\\Unattend.xml"');
    expect(remoteScript).toContain("sc config TermService start= auto");
    expect(remoteScript).toContain('netsh advfirewall firewall add rule name="Allow-RDP-TCP"');
    expect(remoteScript).toContain("--target-disk '/dev/vda'");
    const password = "MockWindowsPassword123!";
    expect(remoteScript).toContain("--password '" + password + "'");
    const remoteScriptWithoutInstallerArgument = remoteScript.replace("--password '" + password + "'", "");
    expect(remoteScriptWithoutInstallerArgument).not.toContain(password);
    const encodedPassword = Buffer.from(password, "utf8").toString("base64");
    expect(remoteScript).toContain("FromBase64String('" + encodedPassword + "')");
    const encodedAdminPassword = Buffer.from(`${password}AdministratorPassword`, "utf16le").toString("base64");
    expect(remoteScript).toContain(`<Value>${encodedAdminPassword}</Value>`);
  });

  it("powers off instead of rebooting, and gives the disk an id, only when the host manages the boot", async () => {
    registerOs({ key: "test-windows", name: "Windows test image", family: "windows", image: "ubuntu-24-04-x64" });
    const scriptFor = async (hostManagedBoot: boolean): Promise<string> => {
      let script = "";
      await launchWindows({
        ip: "192.0.2.10", password: "source-password", windowsPassword: "MockWindowsPassword123!", os: "test-windows", orderId: "test-order-host-boot",
        bootMode: "bios", imageUrl: "https://images.example.test/windows.xz", targetDisk: "/dev/sda", hostManagedBoot,
      }, undefined, { ssh: async (input) => { script = input.stdin ?? ""; return { code: 0, output: "__VPS_PREPARED__" }; } });
      return script;
    };
    const hosted = await scriptFor(true), normal = await scriptFor(false);
    expect(hosted).toContain("fi\nsync\npoweroff\n'''");
    expect(hosted.indexOf("EOF_DISK_ID")).toBeGreaterThan(0);
    expect(hosted.lastIndexOf("EOF_DISK_ID")).toBeLessThan(hosted.indexOf("bash /root/reinstall.sh dd"));
    expect(normal).toContain("fi\nsync\nreboot\n'''");
    expect(normal).not.toContain("EOF_DISK_ID");
    // Without "GRUB" in the boot code reinstall.sh falls back to extlinux, which Linode images do not have.
    expect(hosted).toContain("marker = b'GRUB host-managed boot'");
    expect(hosted).toContain("sector[0:len(marker)] = marker");
  });

  it("embeds Chrome and wallpaper reliably across Server 2012 R2 and modern Windows", async () => {
    registerOs({ key: "test-w2012", name: "Windows Server 2012 R2", family: "windows", image: "ubuntu-24-04-x64" });
    registerOs({ key: "test-w2022", name: "Windows Server 2022", family: "windows", image: "ubuntu-24-04-x64" });
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString("base64");

    let legacyScript = "";
    const legacyRes = await launchWindows({
      ip: "192.0.2.10",
      password: "source-password",
      windowsPassword: "MockWindowsPassword123!",
      os: "test-w2012",
      orderId: "test-order-chrome-2012",
      bootMode: "bios",
      imageUrl: "https://windows.dankastur.com/win2012r2-bios.vhd.zst",
      installChrome: true,
      wallpaperBase64: pngBase64,
      wallpaperExtension: "png",
    }, undefined, {
      ssh: async (input) => {
        legacyScript = input.stdin ?? "";
        return { code: 0, output: "__VPS_PREPARED__" };
      },
    });
    expect(legacyRes.state).toBe("prepared");
    expect(legacyScript).toContain("109.0.5414.129_chrome_installer.exe");
    expect(legacyScript).toContain("SecurityProtocol -bor 3072");
    expect(legacyScript).toContain("'--system-level','--do-not-launch-chrome'");
    expect(legacyScript).toContain("DankaChromeRetry");
    expect(legacyScript).toContain('if exist "%SystemRoot%\\bot-tele-chrome-required" if not exist "%SystemRoot%\\bot-tele-chrome-ready"');
    expect(legacyScript).not.toContain('"%SystemRoot%\\\\bot-tele-chrome-required"');
    expect(legacyScript).toContain('call "%SystemDrive%\\windows-install-chrome.bat"');
    expect(legacyScript).not.toContain('"%SystemDrive%\\\\windows-install-chrome.bat"');
    const fixSection = legacyScript.slice(legacyScript.indexOf("EOF_RDP_FIX"), legacyScript.indexOf("EOF_RDP_TASK"));
    expect(fixSection.indexOf("windows-set-wallpaper.bat") < fixSection.indexOf("windows-install-chrome.bat")).toBe(true);
    expect(legacyScript).toContain("PersonalizationCSP");
    expect(legacyScript).toContain("DesktopImageStatus");
    expect(legacyScript).toContain("HKU\\BotTeleUser\\Control Panel\\Desktop");
    expect(legacyScript).toContain("bot-tele-wallpaper-applied");

    let modernScript = "";
    const modernRes = await launchWindows({
      ip: "192.0.2.10",
      password: "source-password",
      windowsPassword: "MockWindowsPassword123!",
      os: "test-w2022",
      orderId: "test-order-chrome-2022",
      bootMode: "efi",
      imageUrl: "https://windows.dankastur.com/2022-uefi.vhdx.zst",
      installChrome: true,
      wallpaperUrl: "https://cdn.example.test/wallpaper.jpg",
    }, undefined, {
      ssh: async (input) => {
        modernScript = input.stdin ?? "";
        return { code: 0, output: "__VPS_PREPARED__" };
      },
    });
    expect(modernRes.state).toBe("prepared");
    expect(modernScript).toContain("googlechromestandaloneenterprise64.msi");
    expect(modernScript).toContain("WaitForExit(300000)");
    expect(modernScript).toContain("https://cdn.example.test/wallpaper.jpg");
    expect(modernScript).toContain("wallpaper_copy_code");
    expect(modernScript).toContain("bot-tele-stream-write.py");
    expect(modernScript).toContain('if [ "$_magic8" = "conectix" ] || [ "$_magic8" = "vhdxfile" ]; then');
    expect(modernScript).toContain('if first[:8] == b"conectix":');
    expect(modernScript).toContain('elif first[:8] == b"vhdxfile":');
    expect(modernScript).toContain("fDisableClip");
    expect(modernScript).toContain("fDisableCdm");
    expect(modernScript).toContain("rdpclip.exe");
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
