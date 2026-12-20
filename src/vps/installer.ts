import { lookup } from "node:dns/promises";
import { spawn } from "node:child_process";
import net from "node:net";
import { VpsImageModel, VpsInstallOrderModel } from "../database/models/index.js";
import { loadConfig } from "../config/env.js";
import { decryptSecret } from "./crypto.js";
import { execSsh, getRemoteCommandExitCode, type SshProgressStage, type SshTarget } from "./ssh.js";
import { generatePassword, launchWindows, redactInstallerOutput, registerOs, scheduleInstallerReboot, selectWindowsImage, type InstallerDependencies } from "./windowsInstaller.js";

export interface VpsPreflight {
  firmware: "bios" | "uefi";
  diskBytes: number;
  ramBytes: number;
  cpuCores: number;
  architecture: string;
  region: string;
  rootDisk: string;
  directDisk: boolean;
  toolsReady: boolean;
}

export interface VpsInstallTimelineItem {
  step: string;
  durationMs: number;
}

export type InstallerImageStreamMarker =
  | { type: "started" }
  | { type: "finished"; elapsedSeconds: number };

/** Parse a single live reinstall.log line emitted by the Alpine image writer. */
export function parseInstallerImageStreamMarker(line: string): InstallerImageStreamMarker | null {
  if (/\[DANKA_TIMING\]\s+image_stream_write_started=\d+/.test(line)) {
    return { type: "started" };
  }
  const finished = line.match(/\[DANKA_TIMING\]\s+image_stream_write_finished=\d+\s+elapsed_seconds=(\d+)/);
  if (!finished) return null;
  const elapsedSeconds = Number(finished[1]);
  return Number.isSafeInteger(elapsedSeconds) && elapsedSeconds >= 0
    ? { type: "finished", elapsedSeconds }
    : null;
}

interface InstallerImageStreamObserver {
  stop(): void;
  flush(): Promise<void>;
}

function observeInstallerImageStream(
  logUrl: string | undefined,
  onMarker: (marker: InstallerImageStreamMarker) => Promise<void>,
): InstallerImageStreamObserver {
  if (!logUrl || !/^https?:\/\//i.test(logUrl) || typeof WebSocket === "undefined") {
    return { stop: () => undefined, flush: async () => undefined };
  }

  let activeSocket: WebSocket | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let finished = false;
  let markerQueue: Promise<void> = Promise.resolve();

  const scheduleReconnect = (): void => {
    if (stopped || finished || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      connect();
    }, 1_500);
  };

  const connect = (): void => {
    if (stopped || finished || (activeSocket && activeSocket.readyState <= 1)) return;
    try {
      const socket = new WebSocket(logUrl.replace(/^http/i, "ws"));
      activeSocket = socket;
      socket.addEventListener("message", (event: MessageEvent) => {
        for (const line of String(event.data).split(/\r?\n/)) {
          const marker = parseInstallerImageStreamMarker(line);
          if (!marker) continue;
          if (marker.type === "finished") finished = true;
          markerQueue = markerQueue.then(() => onMarker(marker)).catch(() => undefined);
        }
      });
      socket.addEventListener("close", () => {
        if (activeSocket === socket) activeSocket = undefined;
        scheduleReconnect();
      });
      socket.addEventListener("error", () => {
        if (activeSocket === socket) activeSocket = undefined;
        try { socket.close(); } catch { /* Reconnect below if close cannot be emitted. */ }
        scheduleReconnect();
      });
    } catch {
      activeSocket = undefined;
      scheduleReconnect();
    }
  };

  connect();
  return {
    stop: () => {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      const socket = activeSocket;
      activeSocket = undefined;
      try { socket?.close(); } catch { /* The observer is best-effort only. */ }
    },
    flush: () => markerQueue,
  };
}
function shell(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function sanitizeInstallerOutput(value: string): string {
  const line = value
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/https?:\/\/\S+/gi, "[URL]")
    .replace(/\s+/g, " ")
    .trim();
  if (!line || /password|passwd|rdp_bootstrap|installer_password|secret|token|api[_-]?key/i.test(line)) return "";
  return line.slice(-220);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function parseInstallDiskProbe(raw: string): { rootDisk: string; diskBytes: number; directDisk: boolean } {
  const matches = [...raw.matchAll(/^__DANKA_INSTALL_DISK__:(\/dev\/[A-Za-z0-9._-]+):([0-9]+):([01])\r?$/gm)];
  const rootDisk = matches[0]?.[1] ?? "";
  const diskBytes = Number(matches[0]?.[2]);
  if (
    matches.length !== 1 ||
    !/^\/dev\/[A-Za-z0-9._-]+$/.test(rootDisk) ||
    !Number.isSafeInteger(diskBytes) ||
    diskBytes <= 0
  ) {
    throw new Error("Root backing disk could not be identified safely.");
  }
  return { rootDisk, diskBytes, directDisk: matches[0]?.[3] === "1" };
}

export function parseHardwareProbe(raw: string): {
  firmware: "bios" | "uefi";
  ramBytes: number;
  cpuCores: number;
  architecture: string;
  region: string;
  toolsReady: boolean;
  virtualization: string;
} {
  const firmwareMatch = raw.match(/^__DANKA_BOOT_MODE__:(bios|uefi)\r?$/m);
  const virtualizationMatch = raw.match(/^__DANKA_VIRTUALIZATION__:([A-Za-z0-9_.-]+)\r?$/m);
  const hardwareMatches = [...raw.matchAll(/^__DANKA_HARDWARE__:([0-9]+):([0-9]+):([A-Za-z0-9_.-]+):([^:\r\n]*):([01])\r?$/gm)];
  const ramBytes = Number(hardwareMatches[0]?.[1]);
  const cpuCores = Number(hardwareMatches[0]?.[2]);
  const architecture = hardwareMatches[0]?.[3] ?? "";
  const region = hardwareMatches[0]?.[4] ?? "";
  const virtualization = virtualizationMatch?.[1]?.toLowerCase() ?? "unknown";
  if (
    !firmwareMatch ||
    !virtualizationMatch ||
    hardwareMatches.length !== 1 ||
    !Number.isSafeInteger(ramBytes) ||
    ramBytes < 1 ||
    !Number.isSafeInteger(cpuCores) ||
    cpuCores < 1 ||
    !/^[A-Za-z0-9_.-]+$/.test(architecture)
  ) {
    throw new Error("VPS boot mode or hardware information is invalid.");
  }
  if (virtualization === "lxc" || virtualization === "openvz") {
    throw new Error("Unsupported VPS virtualization: " + virtualization + ". Windows DD installation requires KVM or compatible hardware virtualization.");
  }
  return {
    firmware: firmwareMatch[1] === "uefi" ? "uefi" : "bios",
    ramBytes,
    cpuCores,
    architecture,
    region,
    toolsReady: hardwareMatches[0]?.[5] === "1",
    virtualization,
  };
}

export async function preflightVps(
  target: SshTarget,
  onSshStage?: (stage: SshProgressStage) => Promise<void>,
  onProbeStage?: (stage: string) => Promise<void>,
): Promise<VpsPreflight> {
  // Keep the same SSH transport as bot-tele: execute bash -s and pass the
  // script through channel stdin. Each probe is isolated and read-only.
  const remoteShell = target.username === "root" ? "bash -s" : "sudo -n bash -s";
  const diskScript = [
    "set -eu",
    "export LC_ALL=C",
    "root_source=$(findmnt -n -o SOURCE -T /)",
    "root_source=\${root_source%%\\[*}",
    'case "$root_source" in /dev/*) ;; *) exit 1 ;; esac',
    'disks=$(lsblk -srnpo NAME,TYPE "$root_source" | awk \'$2 == "disk" {print $1}\' | sort -u)',
    '[ "$(printf "%s\\n" "$disks" | wc -l)" -eq 1 ] && [ -n "$disks" ]',
    'disk_bytes=$(lsblk -bdrn -o SIZE "$disks")',
    'direct=0; [ -b "$disks" ] && direct=1 || true',
    'printf "__DANKA_INSTALL_DISK__:%s:%s:%s\\n" "$disks" "$disk_bytes" "$direct"',
  ].join("\n");
  const diskOutput = await execSsh(target, remoteShell, 20_000, onSshStage, undefined, diskScript);
  const storage = parseInstallDiskProbe(diskOutput);
  await onProbeStage?.("storage_verified");

  const hardwareScript = [
    "set -eu",
    'if [ -d /sys/firmware/efi ]; then firmware=uefi; else firmware=bios; fi',
    "virtualization=unknown",
    "if command -v systemd-detect-virt >/dev/null 2>&1; then",
    "  virtualization=$(systemd-detect-virt 2>/dev/null || true)",
    "  virtualization=$(printf '%s' \"$virtualization\" | head -n 1 | tr '[:upper:]' '[:lower:]' | tr -cd '[:alnum:]_.-')",
    "  [ -n \"$virtualization\" ] || virtualization=unknown",
    "fi",
    "if [ \"$virtualization\" = unknown ] && [ -d /proc/vz ]; then virtualization=openvz; fi",
    "if [ \"$virtualization\" = unknown ] && [ -r /proc/1/environ ] && grep -aq 'container=lxc' /proc/1/environ; then virtualization=lxc; fi",
    "ram=$(awk '/MemTotal:/ {printf \"%.0f\", $2*1024}' /proc/meminfo)",
    "cpu=$(nproc)",
    "arch=$(uname -m)",
    "region=$(curl -fsS --max-time 2 http://169.254.169.254/metadata/v1/region 2>/dev/null | tr -cd '[:alnum:]_-') || true",
    "tools=1; command -v curl >/dev/null 2>&1 || tools=0; command -v bash >/dev/null 2>&1 || tools=0",
    'printf "__DANKA_BOOT_MODE__:%s\\n" "$firmware"',
    'printf "__DANKA_VIRTUALIZATION__:%s\\n" "$virtualization"',
    'printf "__DANKA_HARDWARE__:%s:%s:%s:%s:%s\\n" "$ram" "$cpu" "$arch" "$region" "$tools"',
  ].join("\n");
  const hardwareOutput = await execSsh(target, remoteShell, 20_000, undefined, undefined, hardwareScript);
  const hardware = parseHardwareProbe(hardwareOutput);
  await onProbeStage?.("hardware_verified");

  return {
    firmware: hardware.firmware,
    diskBytes: storage.diskBytes,
    ramBytes: hardware.ramBytes,
    cpuCores: hardware.cpuCores,
    architecture: hardware.architecture,
    region: hardware.region,
    rootDisk: storage.rootDisk,
    directDisk: storage.directDisk,
    toolsReady: hardware.toolsReady,
  };
}

export function imageForFirmware(image: { biosUrl: string; uefiUrl: string }, firmware: "bios" | "uefi"): string {
  const url = firmware === "uefi" ? image.uefiUrl : image.biosUrl;
  if (!/^https?:\/\//i.test(url)) throw new Error("Image URL for detected firmware is not configured");
  return url;
}

export function ramMeetsMinimum(ramBytes: number, minRamGB: number): boolean {
  // MemTotal excludes RAM reserved by the kernel/hypervisor; a nominal 2 GB VPS
  // commonly reports around 1.9 GiB. Allow up to 10% system-reserved memory.
  return Number.isFinite(ramBytes) && ramBytes >= minRamGB * 1024 ** 3 * 0.9;
}
export function checkImageCompatibility(image: { minStorageGB: number; minRamGB: number; minCpuCores: number; architecture: string; biosUrl?: string; uefiUrl?: string }, preflight: VpsPreflight): string[] {
  const failures: string[] = [];
  const selectedUrl = preflight.firmware === "uefi" ? image.uefiUrl : image.biosUrl;
  if (!selectedUrl || !/^https?:\/\//i.test(selectedUrl)) failures.push("Image URL untuk firmware terdeteksi belum dikonfigurasi.");
  if (preflight.diskBytes < image.minStorageGB * 1024 ** 3) failures.push("Storage is below image requirement.");
  if (!ramMeetsMinimum(preflight.ramBytes, image.minRamGB)) failures.push("RAM is below image requirement (allowing 10% for system-reserved memory).");
  if (preflight.cpuCores < image.minCpuCores) failures.push("CPU cores are below image requirement.");
  if (!preflight.toolsReady) failures.push("Required installer tools curl/bash are not available on the VPS.");
  if (image.architecture !== "any" && image.architecture !== preflight.architecture && !(image.architecture === "x64" && ["x86_64", "amd64"].includes(preflight.architecture))) {
    failures.push("CPU architecture is incompatible.");
  }
  return failures;
}

const REINSTALL_COMMIT = "6a0a2c9b3c678728fe63bc8bbb0ab82c86717830";

export async function installVps(
  orderId: string,
  report: (progress: number, step: string, log: string) => Promise<void>,
  /** Lets a caller store the RDP password before the disk is written, so a restart cannot lose it. */
  options: { windowsPassword?: string; hostManagedBoot?: boolean } = {},
): Promise<{ rdpUsername: string; rdpPassword: string; rdpRegion: string; timeline: VpsInstallTimelineItem[] } | null> {
  const order = await VpsInstallOrderModel.findById(orderId)
    .select("+sshPasswordEncrypted +sshPrivateKeyEncrypted +sshPassphraseEncrypted")
    .lean();
  if (!order) throw new Error("VPS install order not found");
  const image = await VpsImageModel.findById(order.imageId).select("+rdpPasswordEncrypted").lean();
  if (!image) throw new Error("VPS image no longer exists");

  const target: SshTarget = {
    host: order.sshHost,
    port: order.sshPort,
    username: order.sshUsername,
    ...(order.sshPasswordEncrypted ? { password: decryptSecret(order.sshPasswordEncrypted) } : {}),
    ...(order.sshPrivateKeyEncrypted ? { privateKey: decryptSecret(order.sshPrivateKeyEncrypted) } : {}),
    ...(order.sshPassphraseEncrypted ? { passphrase: decryptSecret(order.sshPassphraseEncrypted) } : {}),
  };

  const timeline: VpsInstallTimelineItem[] = [];
  let activeTimelineStep: string | null = null;
  let activeTimelineStartedAt = Date.now();
  const reportStep = async (progress: number, step: string, log: string): Promise<void> => {
    const now = Date.now();
    if (activeTimelineStep !== null && activeTimelineStep !== step) {
      timeline.push({ step: activeTimelineStep, durationMs: Math.max(0, now - activeTimelineStartedAt) });
    }
    if (activeTimelineStep !== step) {
      activeTimelineStep = step;
      activeTimelineStartedAt = now;
    }
    // Progress reporting must never be able to block the actual installer.
    // Mongo/Telegram/API stalls previously left the UI frozen at 5% (ssh_check)
    // even though the SSH timeout itself was bounded.
    await Promise.race([
      report(progress, step, log),
      new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
    ]).catch(() => undefined);
  };
  const finishTimeline = (): VpsInstallTimelineItem[] => {
    if (activeTimelineStep !== null) {
      timeline.push({ step: activeTimelineStep, durationMs: Math.max(0, Date.now() - activeTimelineStartedAt) });
      activeTimelineStep = null;
    }
    return timeline;
  };


  await reportStep(5, "ssh_check", "Connecting to VPS via SSH");
  let preflight: VpsPreflight;
  let url: string;
  try {
    const preflightStartedAt = Date.now();
    const preflightHeartbeat = setInterval(() => {
      const elapsedSeconds = Math.floor((Date.now() - preflightStartedAt) / 1000);
      void reportStep(
        8,
        "ssh_preflight",
        "Read-only disk and hardware preflight is still running (" + elapsedSeconds + "s).",
      );
    }, 15_000);
    try {
      preflight = await withTimeout(
        preflightVps(
          target,
          async (stage) => {
            if (stage === "tcp_connect") {
              await reportStep(6, "ssh_tcp", `Checking TCP SSH at ${target.host}:${target.port}`);
            } else if (stage === "ssh_handshake") {
              await reportStep(7, "ssh_handshake", "TCP port is reachable; authenticating SSH credentials");
            } else {
              await reportStep(8, "ssh_preflight", "SSH authenticated; reading VPS hardware and boot configuration");
            }
          },
          async (stage) => {
            const labels: Record<string, string> = {
              storage_verified: "Root backing disk and capacity verified",
              hardware_verified: "BIOS/UEFI, virtualization, RAM and CPU verified",
            };
            await reportStep(8, "ssh_preflight", labels[stage] ?? ("Hardware probe stage: " + stage));
          },
        ),
        110_000,
        "Read-only VPS preflight exceeded 110 seconds. Disk and hardware SSH probes did not return in time.",
      );
    } finally {
      clearInterval(preflightHeartbeat);
    }
    url = imageForFirmware(image, preflight.firmware);
    const failures = checkImageCompatibility(image, preflight);
    if (failures.length) throw new Error(failures.join(" "));
    if (!/^\/dev\/[A-Za-z0-9._-]+$/.test(preflight.rootDisk)) {
      throw new Error("Root block disk could not be identified safely.");
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    // This boundary is deliberately before installer preparation or any disk write.
    throw new Error("VPS_PREFLIGHT_FAILED:" + message);
  }

  await reportStep(13, "installer_image_check", "Checking that the selected Windows image is reachable from the VPS");
  registerOs({ key: "gacor-windows", name: image.name, family: "windows", image: "ubuntu-24-04-x64" });
  const installerPassword = options.windowsPassword ?? generatePassword();
  const installerDeps: InstallerDependencies = {
    ssh: async (input) => {
      try {
        const output = await execSsh(target, input.command, input.timeoutMs, undefined, undefined, input.stdin);
        return { code: 0, output };
      } catch (error) {
        const rawMessage = error instanceof Error ? error.message : String(error);
        const message = redactInstallerOutput(rawMessage, [
          target.password ?? "",
          target.privateKey ?? "",
          target.passphrase ?? "",
          installerPassword,
          Buffer.from(installerPassword, "utf8").toString("base64"),
          Buffer.from(`${installerPassword}AdministratorPassword`, "utf16le").toString("base64"),
        ]).slice(-8_000);
        const exitCode = getRemoteCommandExitCode(message);
        if (exitCode !== undefined) return { code: exitCode, output: message };
        throw new Error(message || "SSH operation failed without a diagnostic message.");
      }
    },
  };
  const installerStartedAt = Date.now();
  const installerHeartbeat = setInterval(() => {
    const elapsedMinutes = Math.floor((Date.now() - installerStartedAt) / 60_000);
    void reportStep(15, "installer_prepare", "Windows installer preparation is still running (" + elapsedMinutes + " min).").catch(() => undefined);
  }, 30_000);
  let launch: Awaited<ReturnType<typeof launchWindows>>;
  let wallpaperPayload: { base64: string; extension: "jpg" | "png" | "bmp" } | null = null;
  try {
    let selectedImage: string;
    try {
      selectedImage = await selectWindowsImage({
        ip: order.sshHost, password: target.password ?? "", username: target.username,
        candidates: [url],
      }, undefined, installerDeps);
    } catch (error) {
      const detail = error instanceof Error
        ? redactInstallerOutput(error.message, [target.password ?? "", target.privateKey ?? "", target.passphrase ?? ""])
        : "Unknown image check error.";
      throw new Error("VPS_PREFLIGHT_FAILED:Windows image check failed from the VPS: " + detail.slice(0, 600));
    }
    const wallpaperUrl = order.wallpaperUrl || image.wallpaperUrl;
    if (wallpaperUrl) {
      try {
        let response: Response;
        if (wallpaperUrl.startsWith("tgfile:")) {
          const fileId = wallpaperUrl.slice("tgfile:".length);
          const config = loadConfig();
          const fileResponse = await fetch(
            "https://api.telegram.org/bot" + config.BOT_TOKEN + "/getFile?file_id=" + encodeURIComponent(fileId),
            { signal: AbortSignal.timeout(20_000) },
          );
          if (!fileResponse.ok) throw new Error("Telegram getFile HTTP " + fileResponse.status);
          const fileData = await fileResponse.json() as { ok?: boolean; result?: { file_path?: string } };
          const filePath = fileData.result?.file_path;
          if (!fileData.ok || !filePath) throw new Error("Telegram file path tidak tersedia.");
          response = await fetch(
            "https://api.telegram.org/file/bot" + config.BOT_TOKEN + "/" + filePath,
            { signal: AbortSignal.timeout(20_000) },
          );
        } else {
          response = await fetch(wallpaperUrl, {
            headers: {
              "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
              accept: "image/*,*/*;q=0.8",
            },
            signal: AbortSignal.timeout(20_000),
          });
        }
        if (response.ok) {
          const bytes = Buffer.from(await response.arrayBuffer());
          if (bytes.length > 0 && bytes.length <= 8 * 1024 * 1024) {
            const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
            const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
            const isBmp = bytes[0] === 0x42 && bytes[1] === 0x4d;
            if (isJpeg || isPng || isBmp) {
              wallpaperPayload = {
                base64: bytes.toString("base64"),
                extension: isPng ? "png" : isBmp ? "bmp" : "jpg",
              };
            } else {
              console.warn(`[VPS:${orderId}] Wallpaper returned unsupported image format (bytes=${bytes.length})`);
            }
          } else {
            console.warn(`[VPS:${orderId}] Wallpaper size invalid or >8MB (bytes=${bytes.length})`);
          }
        } else {
          console.warn(`[VPS:${orderId}] Wallpaper fetch HTTP ${response.status}`);
        }
      } catch (wallpaperError: unknown) {
        console.warn(`[VPS:${orderId}] Wallpaper pre-fetch failed:`, wallpaperError instanceof Error ? wallpaperError.message : String(wallpaperError));
      }
    }
    await reportStep(15, "installer_prepare", "Image is reachable. Sending Windows installer preparation script over SSH");
    launch = await launchWindows({
      ip: order.sshHost,
      password: target.password ?? "",
      username: target.username,
      windowsPassword: installerPassword,
      os: "gacor-windows",
      orderId,
      bootMode: preflight.firmware === "uefi" ? "efi" : "bios",
      imageUrl: selectedImage,
      targetDisk: preflight.rootDisk,
      hostManagedBoot: options.hostManagedBoot === true,
      installChrome: order.installChrome === true,
      wallpaperBase64: wallpaperPayload?.base64,
      wallpaperExtension: wallpaperPayload?.extension,
      wallpaperUrl: !wallpaperPayload && wallpaperUrl ? wallpaperUrl : undefined,
    }, undefined, installerDeps);
  } finally {
    clearInterval(installerHeartbeat);
  }
  if (launch.state !== "prepared") {
    throw new Error(launch.errorDetail ?? (launch.state === "running"
      ? "Windows installer preparation is already running for this order."
      : "bot-tele Windows installer preparation failed."));
  }

  const rdpUsername = "administrator";
  const rdpPassword = installerPassword;
  await reportStep(78, "reboot", "Scheduling reboot into the Windows installer");
  const rebootState = await scheduleInstallerReboot({
    ip: order.sshHost, password: target.password ?? "", username: target.username, orderId,
  }, undefined, installerDeps);
  if (rebootState !== "scheduled" && rebootState !== "already_scheduled") {
    throw new Error("Windows installer is prepared, but reboot could not be confirmed.");
  }

  await reportStep(88, "waiting_boot", "Waiting for Windows installer image write and first boot");
  let currentBootStep = "waiting_boot";
  const imageStreamObserver = observeInstallerImageStream(launch.logUrl, async (marker) => {
    if (marker.type === "started") {
      currentBootStep = "image_stream_write";
      await reportStep(88, currentBootStep, "Downloading, decompressing and writing the Windows image to disk.");
      return;
    }
    currentBootStep = "windows_first_boot";
    await reportStep(
      88,
      currentBootStep,
      "Image stream finished; image_stream_elapsed_seconds=" + marker.elapsedSeconds + ". Waiting for Windows first boot and RDP bootstrap.",
    );
  });
  try {
    await waitForTcpPort(order.sshHost, 3389, 45 * 60_000, async (elapsedMs) => {
      const elapsedMinutes = Math.floor(elapsedMs / 60_000);
      const phaseLog = currentBootStep === "image_stream_write"
        ? "Windows image is still being downloaded, decompressed and written. "
        : currentBootStep === "windows_first_boot"
          ? "Windows first boot and RDP bootstrap are still running. "
          : "Windows installer is still running. ";
      await reportStep(88, currentBootStep, phaseLog + "Elapsed: " + elapsedMinutes + " minutes; TCP 3389 is not open.");
    });
  } finally {
    imageStreamObserver.stop();
    await imageStreamObserver.flush();
  }
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  await waitForTcpPort(order.sshHost, 3389, 30_000);
  await reportStep(94, "rdp_port", "RDP port 3389 is reachable and stable");

  const rdpRegion = preflight.region
    ? formatDigitalOceanRegion(preflight.region)
    : await detectIpRegion(order.sshHost);

  const wallpaperUrl = order.wallpaperUrl || image.wallpaperUrl;
  const rdpAuthProbeEnabled = process.env.DANKA_RDP_AUTH_PROBE === "1";
  const needsXfreerdp = rdpAuthProbeEnabled || Boolean(wallpaperUrl && !wallpaperPayload);
  const xfreerdpAvailable = needsXfreerdp && await ensureXfreerdp();

  if (rdpAuthProbeEnabled && xfreerdpAvailable) {
    await reportStep(96, "rdp_auth", "Checking RDP authentication");
    await rdpAuth(order.sshHost, rdpUsername, rdpPassword);
    await reportStep(98, "rdp_auth", "RDP authentication succeeded");
  }

  if (wallpaperPayload) {
    await reportStep(100, "ready", "RDP ready and configured wallpaper embedded during Windows setup");
  } else if (wallpaperUrl && xfreerdpAvailable) {
    await reportStep(99, "wallpaper", "Applying configured global/image wallpaper");
    try {
      await applyWallpaper(order.sshHost, rdpUsername, rdpPassword, wallpaperUrl);
      await reportStep(100, "ready", "RDP ready and wallpaper applied");
    } catch (wallpaperError: unknown) {
      console.warn(`[VPS:${orderId}] Post-boot RDP wallpaper fallback failed:`, wallpaperError instanceof Error ? wallpaperError.message : String(wallpaperError));
      await reportStep(100, "ready", "RDP port is open; wallpaper fallback over RemoteApp was rejected by target host");
    }
  } else if (wallpaperUrl) {
    await reportStep(100, "ready", "RDP port is open; wallpaper skipped because pre-fetch failed and xfreerdp is unavailable on the worker");
  } else if (rdpAuthProbeEnabled && !xfreerdpAvailable) {
    await reportStep(100, "ready", "RDP port is open; authentication probe skipped because xfreerdp is unavailable on the worker");
  } else if (rdpAuthProbeEnabled) {
    await reportStep(100, "ready", "RDP authentication succeeded; no wallpaper configured");
  } else {
    await reportStep(100, "ready", "RDP port is open; authentication probe disabled and no wallpaper configured");
  }

  return { rdpUsername, rdpPassword, rdpRegion, timeline: finishTimeline() };
}

const DIGITALOCEAN_REGION_NAMES: Record<string, string> = {
  ams1: "Amsterdam",
  ams2: "Amsterdam",
  ams3: "Amsterdam",
  atl1: "Atlanta",
  blr1: "Bangalore",
  fra1: "Frankfurt",
  lon1: "London",
  nyc1: "New York",
  nyc2: "New York",
  nyc3: "New York",
  sfo1: "San Francisco",
  sfo2: "San Francisco",
  sfo3: "San Francisco",
  sgp1: "Singapore",
  syd1: "Sydney",
  tor1: "Toronto",
};

function formatDigitalOceanRegion(code: string): string {
  const normalized = code.trim().toLowerCase();
  const city = DIGITALOCEAN_REGION_NAMES[normalized];
  return city ? `${city} (${normalized}, DigitalOcean)` : `${normalized} (DigitalOcean metadata)`;
}

async function detectIpRegion(host: string): Promise<string> {
  let ip = host.trim();
  if (!net.isIP(ip)) {
    try {
      ip = (await lookup(ip, { family: 4 })).address;
    } catch {
      return "Unknown (IP geolocation unavailable)";
    }
  }

  const providers = [
    async (): Promise<string | null> => {
      const response = await fetch(
        "https://ipwho.is/" + encodeURIComponent(ip) + "?fields=success,country,region,city",
        { signal: AbortSignal.timeout(6000) },
      );
      if (!response.ok) return null;
      const data = await response.json() as { success?: boolean; country?: string; region?: string; city?: string };
      if (data.success !== true || !data.country) return null;
      return [...new Set([data.city, data.region, data.country].filter((part): part is string => Boolean(part?.trim())))].join(", ");
    },
    async (): Promise<string | null> => {
      const response = await fetch(
        "https://ipapi.co/" + encodeURIComponent(ip) + "/json/",
        { signal: AbortSignal.timeout(6000) },
      );
      if (!response.ok) return null;
      const data = await response.json() as { error?: boolean; country_name?: string; region?: string; city?: string };
      if (data.error || !data.country_name) return null;
      return [...new Set([data.city, data.region, data.country_name].filter((part): part is string => Boolean(part?.trim())))].join(", ");
    },
  ];

  for (const provider of providers) {
    try {
      const region = await provider();
      if (region) return region + " (IP geolocation)";
    } catch {
      // Try the next GeoIP provider.
    }
  }
  return "Unknown (IP geolocation unavailable)";
}

async function waitForTcpPort(host: string, port: number, timeoutMs: number, onWait?: (elapsedMs: number) => Promise<void>): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let lastNoticeAt = startedAt;
  while (Date.now() < deadline) {
    const now = Date.now();
    if (onWait && now - lastNoticeAt >= 5 * 60_000) {
      lastNoticeAt = now;
      await onWait(now - startedAt);
    }
    const remaining = Math.max(1000, deadline - Date.now());
    const ok = await new Promise<boolean>((resolve) => {
      const socket = net.createConnection({ host, port, timeout: Math.min(5000, remaining) });
      const done = (value: boolean) => { socket.destroy(); resolve(value); };
      socket.once("connect", () => done(true));
      socket.once("error", () => done(false));
      socket.once("timeout", () => done(false));
    });
    if (ok) return;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  throw new Error("RDP bootstrap did not expose TCP 3389 within 45 minutes. LocalGPO startup may not have run, the SYSTEM task may have failed, or TermService did not start. Inspect C:\\Windows\\windows-setup.log and Task Scheduler from the provider recovery console.");
}

function runProcess(command: string, args: string[], stdin?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(stderr.trim() || `${command} exited with code ${code ?? "unknown"}`)));
    if (stdin !== undefined) {
      child.stdin.write(stdin);
      child.stdin.end();
    } else {
      child.stdin.end();
    }
  });
}

async function ensureXfreerdp(): Promise<boolean> {
  try {
    await runProcess("sh", ["-lc", "command -v xfreerdp >/dev/null 2>&1"]);
    return true;
  } catch {
    // Best-effort worker dependency bootstrap. Missing xfreerdp must never
    // turn an otherwise READY VPS into a failed installation.
  }

  const installCommands = [
    'if command -v apt-get >/dev/null 2>&1; then export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && (apt-get install -y freerdp-x11 || apt-get install -y freerdp2-x11 || apt-get install -y freerdp3-x11);',
    'elif command -v apk >/dev/null 2>&1; then apk add --no-cache freerdp;',
    'elif command -v dnf >/dev/null 2>&1; then dnf install -y freerdp;',
    'elif command -v yum >/dev/null 2>&1; then yum install -y freerdp;',
    'elif command -v pacman >/dev/null 2>&1; then pacman -Sy --noconfirm freerdp;',
    'else exit 127; fi',
  ].join(" ");
  const command = [
    'if [ "$(id -u)" -eq 0 ]; then',
    installCommands,
    'elif command -v sudo >/dev/null 2>&1; then',
    'sudo -n sh -lc ' + shell(installCommands),
    'else',
    'exit 126;',
    'fi',
  ].join(" ");

  try {
    await runProcess("sh", ["-lc", command]);
  } catch {
    return false;
  }

  try {
    await runProcess("sh", ["-lc", "command -v xfreerdp >/dev/null 2>&1"]);
    return true;
  } catch {
    return false;
  }
}

async function rdpAuth(host: string, username: string, password: string): Promise<void> {
  const args = ["/v:" + host + ":3389", "/u:" + username, "/auth-only", "/cert:ignore", "/from-stdin:force"];
  try {
    await runProcess("xfreerdp", args, password + "\n");
  } catch (error: unknown) {
    if (error instanceof Error && /ENOENT|not found/i.test(error.message)) {
      throw new Error("RDP authentication probe requires xfreerdp on the worker host");
    }
    throw new Error("RDP authentication failed");
  }
}

async function applyWallpaper(host: string, username: string, password: string, wallpaperUrl: string): Promise<void> {
  const safeUrl = wallpaperUrl.replaceAll("'", "''");
  const command = `powershell.exe -NoProfile -NonInteractive -Command "try{[Net.ServicePointManager]::SecurityProtocol=[Net.ServicePointManager]::SecurityProtocol -bor 3072}catch{};$u='${safeUrl}';$p='C:\\Windows\\Web\\Wallpaper\\Danka\\wallpaper.jpg';New-Item -ItemType Directory -Force -Path (Split-Path $p) | Out-Null;Invoke-WebRequest -UseBasicParsing -Headers @{'User-Agent'='Mozilla/5.0'} -Uri $u -OutFile $p;Set-ItemProperty -Path 'HKCU:\\Control Panel\\Desktop' -Name Wallpaper -Value $p;Set-ItemProperty -Path 'HKCU:\\Control Panel\\Desktop' -Name WallpaperStyle -Value '10';Set-ItemProperty -Path 'HKCU:\\Control Panel\\Desktop' -Name TileWallpaper -Value '0';RUNDLL32.EXE user32.dll,UpdatePerUserSystemParameters 1,True"`;
  try {
    await runProcess("xfreerdp", ["/v:" + host + ":3389", "/u:" + username, "/cert:ignore", "/from-stdin:force", "/app:program:cmd.exe,cmd:" + command], password + "\n");
  } catch {
    throw new Error("Wallpaper configuration failed through RDP");
  }
}
