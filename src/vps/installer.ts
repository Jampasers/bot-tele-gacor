import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { spawn } from "node:child_process";
import net from "node:net";
import { VpsImageModel, VpsInstallOrderModel } from "../database/models/index.js";
import { decryptSecret } from "./crypto.js";
import { execSsh, type SshProgressStage, type SshTarget } from "./ssh.js";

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

export function parsePreflight(raw: string): VpsPreflight {
  // SSH progress markers share the command output stream with the final JSON.
  // Ignore those marker lines and parse only the one-line JSON payload.
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^__DANKA_PREFLIGHT__:[a-z_]+$/.test(line));
  let jsonLine: string | undefined;
  for (const line of lines) {
    if (line.startsWith("{") && line.endsWith("}")) jsonLine = line;
  }
  if (!jsonLine) {
    throw new Error("VPS hardware preflight did not return a JSON result.");
  }

  let data: Record<string, string>;
  try {
    data = JSON.parse(jsonLine) as Record<string, string>;
  } catch {
    throw new Error("VPS hardware preflight returned malformed JSON after excluding progress markers.");
  }
  const diskBytes = Number(data.diskBytes);
  const ramBytes = Number(data.ramBytes);
  const cpuCores = Number(data.cpuCores);
  if (!Number.isSafeInteger(diskBytes) || diskBytes < 1 || !Number.isSafeInteger(ramBytes) || ramBytes < 1 || !Number.isSafeInteger(cpuCores) || cpuCores < 1) {
    throw new Error("VPS hardware information is invalid");
  }
  return {
    firmware: data.firmware === "uefi" ? "uefi" : "bios",
    diskBytes,
    ramBytes,
    cpuCores,
    architecture: data.architecture ?? "unknown",
    region: data.region ?? "",
    rootDisk: data.rootDisk ?? "",
    directDisk: data.directDisk === "1",
    toolsReady: data.toolsReady === "1",
  };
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
  const hardwareOutput = await execSsh(target, remoteShell, 20_000, onSshStage, undefined, hardwareScript);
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

export async function installVps(orderId: string, report: (progress: number, step: string, log: string) => Promise<void>): Promise<{ rdpUsername: string; rdpPassword: string; rdpRegion: string; timeline: VpsInstallTimelineItem[] } | null> {
  const order = await VpsInstallOrderModel.findById(orderId).select("+sshPasswordEncrypted").lean();
  if (!order) throw new Error("VPS install order not found");
  const image = await VpsImageModel.findById(order.imageId).select("+rdpPasswordEncrypted").lean();
  if (!image) throw new Error("VPS image no longer exists");

  const target: SshTarget = {
    host: order.sshHost,
    port: order.sshPort,
    username: order.sshUsername,
    ...(order.sshPasswordEncrypted ? { password: decryptSecret(order.sshPasswordEncrypted) } : {}),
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
        "SSH authenticated; hardware probe is still running (" + elapsedSeconds + "s).",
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
        45_000,
        "SSH hardware preflight exceeded 45 seconds. Remote findmnt/lsblk commands or SSH execution did not return.",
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

  await reportStep(12, "installer_prepare", "Preparing pinned reinstall.sh installer");
  const state = "/root/.danka-vps-installer/" + orderId;
  // Use one fresh, Windows-complex password for the entire install flow.
  const installerPassword = "Dk!" + randomBytes(24).toString("base64url") + "#1aA";
  const patchCommit = "18fd18d39006c8527172c1d7833465e94b9cdb95";
  // One credential source of truth for DD Windows installs:
  // reinstall.sh --password -> offline bootstrap -> RDP auth -> READY message.
  const rdpUsername = "administrator";
  const rdpPassword = installerPassword;
  const rdpBootstrapBase64 = Buffer.from(installerPassword, "utf8").toString("base64");
const patchReinstallScript = String.raw`python3 - <<'PY'
from pathlib import Path

reinstall_path = Path("/root/reinstall.sh")
text = reinstall_path.read_text(encoding="utf-8")

# Keep fixed VHDs on the raw streaming path, but treat dynamic VHD/VHDX
# containers as virtual disks. Detect their container signatures directly;
# older Alpine file(1) magic databases do not all recognize VHDX.
normalizer_anchor = "        -e 's/^Zstandard/zstd/i' " + chr(92) + "\n"
if text.count(normalizer_anchor) != 1:
    raise SystemExit("Unable to locate reinstall.sh image type normalizer")
normalizer_rules = (
    "        -e 's/^Microsoft Disk Image Virtual Server or Virtual PC/vhd/i' " + chr(92) + "\n"
    + "        -e 's/^Microsoft Disk Image eXtended/vhdx/i' " + chr(92) + "\n"
)
text = text.replace(normalizer_anchor, normalizer_anchor + normalizer_rules, 1)

file_type_anchor = '        type="$(file -b $file | fix_file_type)"\n'
file_type_replacement = '''        magic="$(head -c 8 "$file" 2>/dev/null || true)"
        case "$magic" in
            conectix) type=vhd ;;
            vhdxfile) type=vhdx ;;
            *) type="$(file -b "$file" | fix_file_type)" ;;
        esac
'''
if text.count(file_type_anchor) != 1:
    raise SystemExit("Unable to safely add VHD/VHDX signature detection")
text = text.replace(file_type_anchor, file_type_replacement, 1)

supported_types = "test_url $img 'raw raw.gzip raw.xz raw.zstd raw.tar.gzip raw.tar.xz raw.tar.zstd' img_type"
expanded_types = (
    "test_url $img 'raw raw.gzip raw.xz raw.zstd raw.tar.gzip raw.tar.xz raw.tar.zstd "
    "vhd vhd.gzip vhd.xz vhd.zstd vhd.tar.gzip vhd.tar.xz vhd.tar.zstd "
    "vhdx vhdx.gzip vhdx.xz vhdx.zstd vhdx.tar.gzip vhdx.tar.xz vhdx.tar.zstd' img_type"
)
if text.count(supported_types) != 1:
    raise SystemExit("Unable to safely extend supported DD image formats")
text = text.replace(supported_types, expanded_types, 1)

efi_anchor = "        if is_efi; then\n            install_pkg hexdump"
efi_replacement = '        if is_efi && [ "$img_type" != "vhd" ] && [ "$img_type" != "vhdx" ]; then\n            install_pkg hexdump'
if text.count(efi_anchor) != 1:
    raise SystemExit("Unable to safely skip raw-sector EFI probe for VHD containers")
text = text.replace(efi_anchor, efi_replacement, 1)

# The upstream curl wrapper limits connection setup but not a stalled transfer.
# Abort a transfer that cannot sustain 1 KiB/s for 60 seconds so preparation
# fails with a useful curl error instead of waiting indefinitely.
curl_anchor = 'if command curl --connect-timeout 10 -f "$@"; then\n'
curl_replacement = 'if command curl --connect-timeout 10 --speed-time 60 --speed-limit 1024 -f "$@"; then\n'
if text.count(curl_anchor) != 1:
    raise SystemExit("Unable to safely add a low-speed timeout to reinstall.sh downloads")
text = text.replace(curl_anchor, curl_replacement, 1)

runtime_trans_anchor = "    curl -Lo $initrd_dir/trans.sh $confhome/trans.sh\n"
if text.count(runtime_trans_anchor) != 1:
    raise SystemExit("Unable to locate trans.sh download line in reinstall.sh")
runtime_trans = '''    curl -Lo $initrd_dir/trans.sh $confhome/trans.sh
        [ -s "$initrd_dir/trans.sh" ] || curl -fsSL -o "$initrd_dir/trans.sh" "$confhome/trans.sh"
        [ -s "$initrd_dir/trans.sh" ] || { echo "Danka trans.sh download failed; aborting before initrd repack." >&2; exit 1; }
        python3 /root/reinstall-patch.py "$initrd_dir/trans.sh"
        grep -Fq "get_zstd_frame_content_size()" "$initrd_dir/trans.sh" || { echo "Danka VHD/VHDX staging patch was not applied to trans.sh; aborting before initrd repack." >&2; exit 1; }
        grep -Fq "vhd|vhdx)" "$initrd_dir/trans.sh" || { echo "Danka VHD/VHDX QEMU handler was not applied to trans.sh; aborting before initrd repack." >&2; exit 1; }
        grep -Fq "partx -s /dev/nbd0" "$initrd_dir/trans.sh" || { echo "Danka partition-table validation was not applied to trans.sh; aborting before initrd repack." >&2; exit 1; }
        grep -Fq "stage_start_bytes" "$initrd_dir/trans.sh" || { echo "Danka staging overlap protection was not applied to trans.sh; aborting before initrd repack." >&2; exit 1; }
'''
text = text.replace(runtime_trans_anchor, runtime_trans, 1)

password_anchor = "    save_password $initrd_dir/configs\n"
if text.count(password_anchor) != 1:
    raise SystemExit("Unable to locate save_password call in reinstall.sh")
password_line = '''    save_password $initrd_dir/configs
        printf "%s" "$rdp_bootstrap_b64" > "$initrd_dir/configs/danka-password-windows-administrator-utf8-base64"
'''
text = text.replace(password_anchor, password_line, 1)

reinstall_path.write_text(text, encoding="utf-8")
PY
`;

const script = [
    "set -eu",
    "umask 077",
    "state=" + shell(state),
    "disk=" + shell(preflight.rootDisk),
    "image=" + shell(url),
    "installer_commit=" + shell(REINSTALL_COMMIT),
    "patch_commit=" + shell(patchCommit),
    "installer_password=" + shell(installerPassword),
    "rdp_bootstrap_b64=" + shell(rdpBootstrapBase64),
    "mkdir -p /root/.danka-vps-installer",
    'if ! mkdir "$state" 2>/dev/null; then',
    '  if [ -f "$state/prepared" ]; then echo __DANKA_PREPARED__; exit 0; fi',
    '  if [ -f "$state/failed" ]; then rm -f "$state/failed"; else echo __DANKA_RUNNING__; exit 0; fi',
    "fi",
    "trap 'touch \"$state/failed\"' EXIT",
    "if command -v cloud-init >/dev/null 2>&1; then if command -v timeout >/dev/null 2>&1; then timeout 20s cloud-init status --wait || true; else cloud-init status --wait || true; fi; fi",
    "for i in $(seq 1 30); do if command -v fuser >/dev/null 2>&1 && { fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1 || fuser /var/lib/apt/lists/lock >/dev/null 2>&1; }; then sleep 2; else break; fi; done",
    "set +e",
    'curl --silent --show-error --location --fail --connect-timeout 15 --max-time 30 --range 0-0 --max-filesize 1048576 "$image" --output /dev/null',
    "image_check_rc=$?",
    "set -e",
    'if [ "$image_check_rc" -ne 0 ] && [ "$image_check_rc" -ne 63 ]; then echo __DANKA_IMAGE_UNREACHABLE__; exit 1; fi',
    "echo '[danka] Downloading pinned reinstall.sh'",
    'curl --connect-timeout 20 --max-time 180 -fLo /root/reinstall.sh "https://raw.githubusercontent.com/bin456789/reinstall/$installer_commit/reinstall.sh"',
    "echo '[danka] Downloading pinned patcher'",
    'curl --connect-timeout 20 --max-time 60 -fLo /root/reinstall-patch.py "https://raw.githubusercontent.com/Jampasers/bot-tele-gacor/$patch_commit/src/vps/reinstall-patch.py"',
    'sed -i "/^confhome=/s|/main$|/$installer_commit|" /root/reinstall.sh',
    'sed -i "/^confhome_cn=/s|/main$|/$installer_commit|" /root/reinstall.sh',
    "sed -i 's/command curl --insecure /command curl /' /root/reinstall.sh",
    "chmod 700 /root/reinstall.sh /root/reinstall-patch.py",
    "if ! command -v python3 >/dev/null 2>&1; then if command -v apt-get >/dev/null 2>&1; then export DEBIAN_FRONTEND=noninteractive; echo '[danka] Installing python3 with apt'; timeout 240 apt-get -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 -o Acquire::Retries=1 update -qq && timeout 240 apt-get -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 install -y python3; elif command -v apk >/dev/null 2>&1; then echo '[danka] Installing python3 with apk'; timeout 240 apk add --no-cache python3; else echo \"python3 is required for Windows bootstrap patching\" >&2; exit 1; fi; fi",
    "echo '[danka] Patching reinstall.sh and initrd transformer'",
    patchReinstallScript,
    "export rdp_bootstrap_b64",
    "installer_started_at=$(date +%s)",
    "echo '[danka] Running reinstall.sh; preparing boot files'",
    'bash /root/reinstall.sh dd \\',
    '  --target-disk "$disk" \\',
    '  --img "$image" \\',
    '  --username administrator \\',
    '  --rdp-port 3389 \\',
    '  --password "$installer_password" </dev/null',
    'touch "$state/prepared"',
    "trap - EXIT",
    "echo __DANKA_PREPARED__",
  ].join("\n");

  if (!script.includes("bash /root/reinstall.sh dd") || !script.includes("echo __DANKA_PREPARED__")) {
    throw new Error("Internal VPS installer command is incomplete; refusing to start preparation.");
  }

  // The remote setup can take several minutes while reinstall.sh downloads and
  // repacks its boot environment. Stream sanitized output and emit a heartbeat so
  // Telegram never looks frozen at 12% while the SSH command is still alive.
  const installerStartedAt = Date.now();
  let outputBuffer = "";
  let lastRemoteLine = "";
  const onInstallerOutput = (chunk: string): void => {
    const parts = (outputBuffer + chunk).split(/[\r\n]+/);
    outputBuffer = parts.pop() ?? "";
    for (const part of parts) {
      const safeLine = sanitizeInstallerOutput(part);
      if (safeLine) lastRemoteLine = safeLine;
    }
  };

  const heartbeat = setInterval(() => {
    const elapsedMinutes = Math.floor((Date.now() - installerStartedAt) / 60_000);
    const detail = lastRemoteLine
      ? "Installer masih berjalan (" + elapsedMinutes + " menit). Output terakhir: " + lastRemoteLine
      : "Installer masih berjalan (" + elapsedMinutes + " menit). Belum ada baris output baru dari reinstall.sh.";
    void reportStep(12, "installer_prepare", detail);
  }, 30_000);

  let result: string;
  try {
    const remoteShell = target.username === "root" ? "bash -s" : "sudo -n bash -s";
    result = await execSsh(target, remoteShell, 15 * 60_000, undefined, onInstallerOutput, script);
  } catch (error: unknown) {
    const finalLine = sanitizeInstallerOutput(outputBuffer);
    if (finalLine) lastRemoteLine = finalLine;
    const reason = error instanceof Error ? error.message : String(error);
    if (reason.includes("__DANKA_IMAGE_UNREACHABLE__")) {
      throw new Error("Windows image cannot be reached from the VPS. Installer preparation stopped before reinstall.sh or disk changes.");
    }
    throw new Error(reason + (lastRemoteLine ? "\nLast installer output: " + lastRemoteLine : ""));
  } finally {
    clearInterval(heartbeat);
  }
  if (result.includes("__DANKA_RUNNING__")) throw new Error("Installer preparation is already running for this order.");
  if (!result.includes("__DANKA_PREPARED__")) {
    const diagnostic = result.trim().slice(-6000);
    throw new Error(
      "reinstall.sh returned without confirming installer preparation." +
      (diagnostic ? "\nLast remote output:\n" + diagnostic : " Remote output was empty."),
    );
  }

  await reportStep(78, "reboot", "Scheduling reboot into the Windows installer");
  const reboot = [
    "set -eu",
    "state=" + shell(state),
    'test -f "$state/prepared"',
    'if ! mkdir "$state/reboot-requested" 2>/dev/null; then echo __DANKA_REBOOT_ALREADY__; exit 0; fi',
    '(sleep 2 && reboot) >/dev/null 2>&1 &',
    "echo __DANKA_REBOOT_SCHEDULED__",
  ].join("\n");
  const rebootResult = await execSsh(target, "bash -lc " + shell(reboot), 20_000);
  if (!rebootResult.includes("__DANKA_REBOOT_SCHEDULED__") && !rebootResult.includes("__DANKA_REBOOT_ALREADY__")) {
    throw new Error("Installer was prepared, but reboot could not be confirmed.");
  }

  // Match the legacy bot behavior: rebooting into Windows can take a long time.
  // Do not fail/refund merely because RDP is not open during the first few minutes.
  // Keep this worker alive while Windows finishes boot/OOBE and enables RDP.
  await reportStep(88, "waiting_boot", "Waiting for LocalGPO SYSTEM startup task to configure RDP; task retries every 2 minutes");
  await waitForTcpPort(order.sshHost, 3389, 45 * 60_000, async (elapsedMs) => {
    const elapsedMinutes = Math.floor(elapsedMs / 60_000);
    await reportStep(
      88,
      "waiting_boot",
      "Waiting for LocalGPO SYSTEM bootstrap; retry interval 2 minutes. Elapsed: " + elapsedMinutes + " minutes. TCP 3389 is still closed.",
    );
  });
  // Require two consecutive successful probes, like the legacy monitoring flow,
  // so a transient listener does not mark the VPS READY prematurely.
  await new Promise((resolve) => setTimeout(resolve, 5000));
  await waitForTcpPort(order.sshHost, 3389, 30_000);
  await reportStep(94, "rdp_port", "RDP port 3389 is reachable and stable");

  const rdpRegion = preflight.region
    ? formatDigitalOceanRegion(preflight.region)
    : await detectIpRegion(order.sshHost);

  const rdpProbeAvailable = process.env.DANKA_RDP_AUTH_PROBE === "1" && await ensureXfreerdp();
  if (!rdpProbeAvailable) {
    await reportStep(100, "ready", "RDP port is open; authentication probe skipped because xfreerdp is unavailable on the worker");
    return { rdpUsername, rdpPassword, rdpRegion, timeline: finishTimeline() };
  }

  await reportStep(96, "rdp_auth", "Checking RDP authentication");
  await rdpAuth(order.sshHost, rdpUsername, rdpPassword);
  await reportStep(98, "rdp_auth", "RDP authentication succeeded");
  if (image.wallpaperUrl) {
    await reportStep(99, "wallpaper", "Applying configured wallpaper");
    await applyWallpaper(order.sshHost, rdpUsername, rdpPassword, image.wallpaperUrl);
    await reportStep(100, "ready", "RDP and wallpaper checks completed");
  } else {
    await reportStep(100, "ready", "RDP check completed; no wallpaper configured");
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
  const command = `powershell.exe -NoProfile -NonInteractive -Command "$u='${safeUrl}';$p='C:\\Windows\\Web\\Wallpaper\\Danka\\wallpaper.jpg';New-Item -ItemType Directory -Force -Path (Split-Path $p) | Out-Null;Invoke-WebRequest -UseBasicParsing -Uri $u -OutFile $p;Set-ItemProperty -Path 'HKCU:\\Control Panel\\Desktop' -Name Wallpaper -Value $p;RUNDLL32.EXE user32.dll,UpdatePerUserSystemParameters 1,True"`;
  try {
    await runProcess("xfreerdp", ["/v:" + host + ":3389", "/u:" + username, "/cert:ignore", "/from-stdin:force", "/app:program:cmd.exe,cmd:" + command], password + "\n");
  } catch {
    throw new Error("Wallpaper configuration failed through RDP");
  }
}
