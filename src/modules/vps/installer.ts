import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { spawn } from "node:child_process";
import net from "node:net";
import { VpsImageModel, VpsInstallOrderModel } from "../../database/models/index.js";
import { decryptSecret } from "./crypto.js";
import { execSsh, type SshTarget } from "./ssh.js";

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

function parsePreflight(raw: string): VpsPreflight {
  const data = JSON.parse(raw) as Record<string, string>;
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

export async function preflightVps(target: SshTarget): Promise<VpsPreflight> {
  const raw = await execSsh(target, [
    "set -eu",
    "firmware=\"bios\"; test -d /sys/firmware/efi && firmware=\"uefi\" || true",
    "root_source=$(findmnt -n -o SOURCE -T / || true)",
    "root_source=\${root_source%%\\[*}",
    "disk=$(lsblk -srnpo NAME,TYPE \"$root_source\" 2>/dev/null | while read -r name type; do [ \"$type\" = \"disk\" ] && printf '%s\\n' \"$name\"; done | sort -u)",
    "set -- $disk; if [ \"$#\" -ne 1 ]; then disk=\"\"; fi",
    "size=0; if [ -n \"$disk\" ]; then size=$(lsblk -bdrn -o SIZE \"$disk\" 2>/dev/null || echo 0); fi",
    "ram=$(awk '/MemTotal:/ {print $2*1024}' /proc/meminfo)",
    "cpu=$(nproc)",
    "arch=$(uname -m)",
    "region=$(curl -fsS --max-time 2 http://169.254.169.254/metadata/v1/region 2>/dev/null | tr -cd '[:alnum:]_-')",
    "tools=1; command -v curl >/dev/null 2>&1 || tools=0; command -v bash >/dev/null 2>&1 || tools=0",
    "direct=0; [ -n \"$disk\" ] && [ -b \"$disk\" ] && direct=1 || true",
    "printf '{\"firmware\":\"%s\",\"diskBytes\":%s,\"ramBytes\":%s,\"cpuCores\":%s,\"architecture\":\"%s\",\"region\":\"%s\",\"rootDisk\":\"%s\",\"directDisk\":\"%s\",\"toolsReady\":\"%s\"}\\n' \"$firmware\" \"$size\" \"$ram\" \"$cpu\" \"$arch\" \"$region\" \"$disk\" \"$direct\" \"$tools\"",
  ].join("\n"));
  return parsePreflight(raw);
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
    await report(progress, step, log);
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
    preflight = await preflightVps(target);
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
  const patchCommit = "714b1b912377ccf00616255733d5717e78cc74bd";
  // One credential source of truth for DD Windows installs:
  // reinstall.sh --password -> offline bootstrap -> RDP auth -> READY message.
  const rdpUsername = "administrator";
  const rdpPassword = installerPassword;
  const rdpBootstrapBase64 = Buffer.from(installerPassword, "utf8").toString("base64");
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
    'curl --connect-timeout 20 --max-time 180 -fLo /root/reinstall.sh "https://raw.githubusercontent.com/bin456789/reinstall/$installer_commit/reinstall.sh"',
    'curl --connect-timeout 20 --max-time 60 -fLo /root/reinstall-patch.py "https://raw.githubusercontent.com/Jampasers/bot-tele-gacor/$patch_commit/src/modules/vps/reinstall-patch.py"',
    'sed -i "/^confhome=/s|/main$|/$installer_commit|" /root/reinstall.sh',
    'sed -i "/^confhome_cn=/s|/main$|/$installer_commit|" /root/reinstall.sh',
    "sed -i 's/command curl --insecure /command curl /' /root/reinstall.sh",
    "chmod 700 /root/reinstall.sh /root/reinstall-patch.py",
    "if ! command -v python3 >/dev/null 2>&1; then if command -v apt-get >/dev/null 2>&1; then export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y python3; elif command -v apk >/dev/null 2>&1; then apk add --no-cache python3; else echo \"python3 is required for Windows bootstrap patching\" >&2; exit 1; fi; fi",
    "python3 - <<'PY'\nfrom pathlib import Path\n\nreinstall_path = Path(\"/root/reinstall.sh\")\ntext = reinstall_path.read_text(encoding=\"utf-8\")\n\n# Normalize image signatures after upstream punctuation cleanup.\nnormalizer_anchor = \"        -e 's/^Zstandard/zstd/i' \" + chr(92) + \"\\n\"\nif text.count(normalizer_anchor) != 1:\n    raise SystemExit(\"Unable to safely patch disk image type normalization\")\nnormalizer_rules = (\n    \"        -e 's/^Microsoft Disk Image Virtual Server or Virtual PC/raw/i' \" + chr(92) + \"\\n\"\n    + \"        -e 's/^Microsoft Disk Image Extended/vhdx/i' \" + chr(92) + \"\\n\"\n)\ntext = text.replace(normalizer_anchor, normalizer_anchor + normalizer_rules, 1)\n\n# Accept raw and VHDX archives across common compression wrappers.\nsupported_types = \"test_url $img 'raw raw.gzip raw.xz raw.zstd raw.tar.gzip raw.tar.xz raw.tar.zstd' img_type\"\nexpanded_types = \"test_url $img 'raw raw.gzip raw.xz raw.zstd raw.tar.gzip raw.tar.xz raw.tar.zstd vhdx vhdx.gzip vhdx.xz vhdx.zstd vhdx.tar.gzip vhdx.tar.xz vhdx.tar.zstd' img_type\"\nif text.count(supported_types) != 1:\n    raise SystemExit(\"Unable to safely extend supported DD image types\")\ntext = text.replace(supported_types, expanded_types, 1)\n\n# A VHDX header is not an EFI partition table. Its EFI layout is inside VHDX.\nefi_check_anchor = expanded_types + \"\\n\\n        if is_efi; then\"\nif text.count(efi_check_anchor) != 1:\n    raise SystemExit(\"Unable to safely adapt the UEFI signature check for VHDX\")\ntext = text.replace(\n    efi_check_anchor,\n    expanded_types + \"\\n\\n        if is_efi && [ \\\"$img_type\\\" != \\\"vhdx\\\" ]; then\",\n    1,\n)\n\n# Patch trans.sh after it has been downloaded into the initrd.\ntrans_download = \"    curl -Lo $initrd_dir/trans.sh $confhome/trans.sh\\n\"\ntrans_patch_shell = r'''    python3 - \"$initrd_dir/trans.sh\" <<'PY_DANKA_VHDX'\nfrom pathlib import Path\nimport sys\n\ntrans_path = Path(sys.argv[1])\ntrans_text = trans_path.read_text(encoding=\"utf-8\")\n\n# Route VHDX through the staging partition and QEMU block layer, while keeping\n# the DD Windows post-install customizer selected.\nmode_anchor = '    if [ \"$distro\" = \"dd\" ] && [ \"$img_type\" = \"qemu\" ]; then\\n'\nif trans_text.count(mode_anchor) != 1:\n    raise SystemExit(\"Unable to locate DD image-mode selection in trans.sh\")\nvhdx_mode = '    if [ \"$distro\" = \"dd\" ] && [ \"$img_type\" = \"vhdx\" ]; then\\n        cloud_image=1\\n    fi\\n\\n'\ntrans_text = trans_text.replace(mode_anchor, vhdx_mode + mode_anchor, 1)\n\nraw_case_anchor = (\n    \"        raw)\\n\"\n    \"            # 暂时没用到 raw 格式的云镜像\\n\"\n)\nif trans_text.count(raw_case_anchor) != 1:\n    raise SystemExit(\"Unable to locate cloud-image DD dispatch in trans.sh\")\nvhdx_case = (\n    \"        vhdx)\\n\"\n    \"            create_part\\n\"\n    \"            download_qcow\\n\"\n    \"            vhdx_virtual_bytes=$(qemu-img info --output=json \\\"$qcow_file\\\" | grep -Eo '\\\"virtual-size\\\"[[:space:]]*:[[:space:]]*[0-9]+' | grep -Eo '[0-9]+' | head -n 1)\\n\"\n    \"            vhdx_os_bytes=$(blockdev --getsize64 \\\"/dev/$(xda 1)\\\")\\n\"\n    \"            case \\\"$vhdx_virtual_bytes\\\" in\\n\"\n    \"                ''|*[!0-9]*) error_and_exit \\\"Could not safely read VHDX virtual size.\\\" ;;\\n\"\n    \"            esac\\n\"\n    \"            if [ \\\"$vhdx_virtual_bytes\\\" -gt \\\"$vhdx_os_bytes\\\" ]; then\\n\"\n    \"                error_and_exit \\\"VHDX virtual disk is larger than the safe OS partition available beside its staging image.\\\"\\n\"\n    \"            fi\\n\"\n    \"            dd_qcow\\n\"\n    \"            modify_os_on_disk windows\\n\"\n    \"            ;;\\n\"\n)\ntrans_text = trans_text.replace(raw_case_anchor, vhdx_case + raw_case_anchor, 1)\nif trans_text.count(\"        vhdx)\\n\") != 1:\n    raise SystemExit(\"Windows VHDX block-device handler verification failed\")\ntrans_path.write_text(trans_text, encoding=\"utf-8\")\nPY_DANKA_VHDX\n'''\nif text.count(trans_download) != 1:\n    raise SystemExit(\"Unable to locate the trans.sh download step\")\ntext = text.replace(trans_download, trans_download + trans_patch_shell, 1)\n\nif \"VHDX virtual disk is larger than the safe OS partition\" not in text:\n    raise SystemExit(\"VHDX staging safety check was not embedded\")\nreinstall_path.write_text(text, encoding=\"utf-8\")\nPY",
    "grep -Fq 's/^Microsoft Disk Image Virtual Server or Virtual PC/raw/i' /root/reinstall.sh || { echo \"VHD image type compatibility patch failed; aborting before reboot.\" >&2; exit 1; }\ngrep -Fq 's/^Microsoft Disk Image Extended/vhdx/i' /root/reinstall.sh || { echo \"VHDX image type compatibility patch failed; aborting before reboot.\" >&2; exit 1; }\ngrep -Fq 'vhdx vhdx.gzip vhdx.xz vhdx.zstd' /root/reinstall.sh || { echo \"VHDX formats are not enabled in the DD validator; aborting before reboot.\" >&2; exit 1; }\ngrep -Fq 'img_type\" != \"vhdx' /root/reinstall.sh || { echo \"VHDX UEFI header check was not adapted; aborting before reboot.\" >&2; exit 1; }\ngrep -Fq 'VHDX virtual disk is larger than the safe OS partition' /root/reinstall.sh || { echo \"VHDX staging safety check was not embedded; aborting before reboot.\" >&2; exit 1; }\ngrep -Fq 'modify_os_on_disk windows' /root/reinstall.sh || { echo \"Windows VHDX handler was not embedded; aborting before reboot.\" >&2; exit 1; }",
    `sed -i '/^[[:space:]]*save_password \\$initrd_dir\\/configs$/a\\        printf "%s" "\\$rdp_bootstrap_b64" > "\\$initrd_dir/configs/danka-password-windows-administrator-utf8-base64"' /root/reinstall.sh`,
    `sed -i '/^        printf "%s" "\\$rdp_bootstrap_b64" > "\\$initrd_dir\\/configs\\/danka-password-windows-administrator-utf8-base64"$/a\\        python3 /root/reinstall-patch.py "\\$initrd_dir/trans.sh"' /root/reinstall.sh`,
    "grep -Fq 'python3 /root/reinstall-patch.py' /root/reinstall.sh || { echo 'Danka OOBE patch injection failed; aborting before reboot.' >&2; exit 1; }",
    "grep -Fq 'danka-password-windows-administrator-utf8-base64' /root/reinstall.sh || { echo 'Danka password bootstrap injection failed; aborting before reboot.' >&2; exit 1; }",
    "export rdp_bootstrap_b64",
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

  const result = await execSsh(target, "bash -lc " + shell(script), 15 * 60_000);
  if (result.includes("__DANKA_RUNNING__")) throw new Error("Installer preparation is already running for this order.");
  if (!result.includes("__DANKA_PREPARED__")) throw new Error("reinstall.sh did not confirm that the Windows installer was prepared.");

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
