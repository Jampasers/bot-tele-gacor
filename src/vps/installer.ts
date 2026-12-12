import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { spawn } from "node:child_process";
import net from "node:net";
import { VpsImageModel, VpsInstallOrderModel } from "../database/models/index.js";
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
  const patchCommit = "e727866a4171f5300017b05ab9bdc541ccbf74af";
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
    'curl --connect-timeout 20 --max-time 60 -fLo /root/reinstall-patch.py "https://raw.githubusercontent.com/Jampasers/bot-tele-gacor/$patch_commit/src/vps/reinstall-patch.py"',
    'sed -i "/^confhome=/s|/main$|/$installer_commit|" /root/reinstall.sh',
    'sed -i "/^confhome_cn=/s|/main$|/$installer_commit|" /root/reinstall.sh',
    "sed -i 's/command curl --insecure /command curl /' /root/reinstall.sh",
    "chmod 700 /root/reinstall.sh /root/reinstall-patch.py",
    "if ! command -v python3 >/dev/null 2>&1; then if command -v apt-get >/dev/null 2>&1; then export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y python3; elif command -v apk >/dev/null 2>&1; then apk add --no-cache python3; else echo \"python3 is required for Windows bootstrap patching\" >&2; exit 1; fi; fi",
    "python3 - <<'PY'\nfrom pathlib import Path\n\nreinstall_path = Path(\"/root/reinstall.sh\")\ntext = reinstall_path.read_text(encoding=\"utf-8\")\n\n# Keep fixed VHDs on the raw streaming path, but treat dynamic VHD/VHDX\n# containers as virtual disks. Detect their container signatures directly;\n# older Alpine file(1) magic databases do not all recognize VHDX.\nnormalizer_anchor = \"        -e 's/^Zstandard/zstd/i' \" + chr(92) + \"\\n\"\nif text.count(normalizer_anchor) != 1:\n    raise SystemExit(\"Unable to locate reinstall.sh image type normalizer\")\nnormalizer_rules = (\n    \"        -e 's/^Microsoft Disk Image Virtual Server or Virtual PC/vhd/i' \" + chr(92) + \"\\n\"\n    + \"        -e 's/^Microsoft Disk Image eXtended/vhdx/i' \" + chr(92) + \"\\n\"\n)\ntext = text.replace(normalizer_anchor, normalizer_anchor + normalizer_rules, 1)\n\nfile_type_anchor = '        type=\"$(file -b $file | fix_file_type)\"\\n'\nfile_type_replacement = '''        magic=\"$(head -c 8 \"$file\" 2>/dev/null || true)\"\n        case \"$magic\" in\n            conectix) type=vhd ;;\n            vhdxfile) type=vhdx ;;\n            *) type=\"$(file -b \"$file\" | fix_file_type)\" ;;\n        esac\n'''\nif text.count(file_type_anchor) != 1:\n    raise SystemExit(\"Unable to safely add VHD/VHDX signature detection\")\ntext = text.replace(file_type_anchor, file_type_replacement, 1)\n\nsupported_types = \"test_url $img 'raw raw.gzip raw.xz raw.zstd raw.tar.gzip raw.tar.xz raw.tar.zstd' img_type\"\nexpanded_types = (\n    \"test_url $img 'raw raw.gzip raw.xz raw.zstd raw.tar.gzip raw.tar.xz raw.tar.zstd \"\n    \"vhd vhd.gzip vhd.xz vhd.zstd vhd.tar.gzip vhd.tar.xz vhd.tar.zstd \"\n    \"vhdx vhdx.gzip vhdx.xz vhdx.zstd vhdx.tar.gzip vhdx.tar.xz vhdx.tar.zstd' img_type\"\n)\nif text.count(supported_types) != 1:\n    raise SystemExit(\"Unable to safely extend supported DD image formats\")\ntext = text.replace(supported_types, expanded_types, 1)\n\nefi_anchor = \"        if is_efi; then\\n            install_pkg hexdump\"\nefi_replacement = '        if is_efi && [ \"$img_type\" != \"vhd\" ] && [ \"$img_type\" != \"vhdx\" ]; then\\n            install_pkg hexdump'\nif text.count(efi_anchor) != 1:\n    raise SystemExit(\"Unable to safely skip raw-sector EFI probe for VHD containers\")\ntext = text.replace(efi_anchor, efi_replacement, 1)\nreinstall_path.write_text(text, encoding=\"utf-8\")\n\ntrans_path = Path(\"/reinstall-tmp/initrd/trans.sh\")\ntrans = trans_path.read_text(encoding=\"utf-8\")\n\n# Read the decompressed Zstandard frame size before create_part wipes/repartitions\n# the target. This lets the installer reserve enough space for the staged VHD file.\nzstd_helper = r'''get_zstd_frame_content_size() {\n    apk add curl python3 >/dev/null\n    local header=/tmp/danka-zstd-frame-header\n    curl -fsSL --range 0-17 --max-time 20 \"$img\" 2>/dev/null | head -c 18 >\"$header\"\n    python3 - \"$header\" <<'PY_DANKA_ZSTD_SIZE'\nimport sys\n\ndata = open(sys.argv[1], \"rb\").read()\nif len(data) < 5 or data[:4] != bytes((0x28, 0xB5, 0x2F, 0xFD)):\n    raise SystemExit(\"Zstandard frame header is missing or unsupported\")\n\ndescriptor = data[4]\ncontent_size_flag = descriptor >> 6\nsingle_segment = (descriptor >> 5) & 1\ndictionary_flag = descriptor & 0x03\nposition = 5 + (0 if single_segment else 1) + (0, 1, 2, 4)[dictionary_flag]\ncontent_size_length = {\n    0: 1 if single_segment else 0,\n    1: 2,\n    2: 4,\n    3: 8,\n}[content_size_flag]\nif content_size_length == 0 or len(data) < position + content_size_length:\n    raise SystemExit(\"Zstandard frame does not declare its decompressed size\")\nsize = int.from_bytes(data[position:position + content_size_length], \"little\")\nif content_size_length == 2:\n    size += 256\nif size <= 0:\n    raise SystemExit(\"Zstandard frame declares an invalid decompressed size\")\nprint(size)\nPY_DANKA_ZSTD_SIZE\n}\n'''\ncloud_size_anchor = \"get_cloud_image_part_size() {\\n\"\nif trans.count(cloud_size_anchor) != 1:\n    raise SystemExit(\"Unable to locate cloud image staging-size function\")\ntrans = trans.replace(cloud_size_anchor, zstd_helper + \"\\n\" + cloud_size_anchor, 1)\n\ncloud_size_body_anchor = 'get_cloud_image_part_size() {\\n'\ncloud_size_body = '''get_cloud_image_part_size() {\n    if [ \"$distro\" = \"dd\" ] && { [ \"$img_type\" = \"vhd\" ] || [ \"$img_type\" = \"vhdx\" ]; }; then\n        case \"$img_type_warp\" in\n            *zstd)\n                size_bytes=$(get_zstd_frame_content_size) || error_and_exit \"Cannot determine decompressed VHD/VHDX size from the Zstandard header; refusing to repartition the disk.\"\n                echo \"$(get_part_size_mb_for_file_size_b \"$size_bytes\")MiB\"\n                return\n                ;;\n            \"\")\n                size_bytes=$(get_http_file_size \"$img\") || error_and_exit \"Cannot determine VHD/VHDX file size; refusing to repartition the disk.\"\n                echo \"$(get_part_size_mb_for_file_size_b \"$size_bytes\")MiB\"\n                return\n                ;;\n            *)\n                error_and_exit \"VHD/VHDX containers require a Zstandard or uncompressed image so staging size can be calculated safely.\"\n                ;;\n        esac\n    fi\n'''\nif trans.count(cloud_size_body_anchor) != 1:\n    raise SystemExit(\"Unable to insert VHD/VHDX staging-size calculation\")\ntrans = trans.replace(cloud_size_body_anchor, cloud_size_body, 1)\n\n# Resolve the staging size before wipefs/parted changes the target disk.\ncreate_part_anchor = 'create_part() {\\n    # 除了 dd 都会用到\\n    info \"Create Part\"\\n'\ncreate_part_prefix = '''create_part() {\n    # 除了 dd 都会用到\n    info \"Create Part\"\n\n    # Calculate container staging requirements before the first destructive disk operation.\n    if [ \"$distro\" = \"dd\" ] && { [ \"$img_type\" = \"vhd\" ] || [ \"$img_type\" = \"vhdx\" ]; }; then\n        installer_part_size=\"$(get_cloud_image_part_size)\"\n    fi\n'''\nif trans.count(create_part_anchor) != 1:\n    raise SystemExit(\"Unable to locate create_part pre-wipe section\")\ntrans = trans.replace(create_part_anchor, create_part_prefix, 1)\n\nlate_size_call = '        installer_part_size=\"$(get_cloud_image_part_size)\"\\n'\nif trans.count(late_size_call) != 1:\n    raise SystemExit(\"Unable to locate the existing cloud-image size call\")\ntrans = trans.replace(\n    late_size_call,\n    '        [ -n \"$installer_part_size\" ] || installer_part_size=\"$(get_cloud_image_part_size)\"\\n',\n    1,\n)\n\n# Route dynamic VHD and all VHDX through QEMU's virtual block layer.\nmode_anchor = '    if [ \"$distro\" = \"dd\" ] && [ \"$img_type\" = \"qemu\" ]; then\\n'\nif trans.count(mode_anchor) != 1:\n    raise SystemExit(\"Unable to locate DD QEMU mode selection\")\nvhd_mode = '''    if [ \"$distro\" = \"dd\" ] && { [ \"$img_type\" = \"vhd\" ] || [ \"$img_type\" = \"vhdx\" ]; }; then\n        cloud_image=1\n    fi\n\n'''\ntrans = trans.replace(mode_anchor, vhd_mode + mode_anchor, 1)\n\nraw_case_anchor = (\n    \"        raw)\\n\"\n    \"            # 暂时没用到 raw 格式的云镜像\\n\"\n)\nif trans.count(raw_case_anchor) != 1:\n    raise SystemExit(\"Unable to locate cloud-image DD dispatch\")\ncontainer_case = r'''        vhd|vhdx)\n            create_part\n            download_qcow\n\n            image_info=$(qemu-img info --output=json \"$qcow_file\") || error_and_exit \"QEMU cannot read the downloaded Windows virtual disk.\"\n            backing_file=$(printf '%s\\n' \"$image_info\" | sed -n 's/^[[:space:]]*\"backing-filename\":[[:space:]]*\"\\(.*\\)\".*/\\1/p' | head -n 1)\n            [ -z \"$backing_file\" ] || error_and_exit \"Windows image is a differencing disk and requires an unavailable parent image.\"\n            image_format=$(printf '%s\\n' \"$image_info\" | sed -n 's/^[[:space:]]*\"format\":[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p' | head -n 1)\n            case \"$img_type:$image_format\" in\n                vhd:vpc|vhdx:vhdx) ;;\n                *) error_and_exit \"Downloaded container format mismatch: expected $img_type, QEMU detected $image_format.\" ;;\n            esac\n\n            virtual_bytes=$(printf '%s\\n' \"$image_info\" | sed -n 's/^[[:space:]]*\"virtual-size\":[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' | head -n 1)\n            stage_file_bytes=$(stat -c %s \"$qcow_file\")\n            stage_dev=$(findmnt -n -o SOURCE /installer)\n            stage_dev=$(readlink -f \"$stage_dev\")\n            stage_partition_bytes=$(blockdev --getsize64 \"$stage_dev\")\n            stage_partno=$(lsblk -nro PARTN \"$stage_dev\" | head -n 1)\n            stage_start_bytes=$(parted -m -s \"/dev/$xda\" unit B print | awk -F: -v n=\"$stage_partno\" '$1 == n { gsub(/B/, \"\", $2); print $2; exit }')\n\n            case \"$virtual_bytes:$stage_file_bytes:$stage_partition_bytes:$stage_partno:$stage_start_bytes\" in\n                *[!0-9:]*|:*|*::*) error_and_exit \"Could not safely determine Windows image/staging disk geometry.\" ;;\n            esac\n            if [ \"$stage_file_bytes\" -gt \"$stage_partition_bytes\" ]; then\n                error_and_exit \"Decompressed Windows image is larger than the installer staging partition.\"\n            fi\n            if [ \"$virtual_bytes\" -gt \"$stage_start_bytes\" ]; then\n                error_and_exit \"Windows virtual disk would overwrite its own staged source image; use a larger VPS disk.\"\n            fi\n\n            connect_qcow\n            if ! partx -s /dev/nbd0 >/tmp/danka-windows-image-partitions 2>/dev/null; then\n                disconnect_qcow\n                error_and_exit \"QEMU opened the Windows image, but its virtual disk has no readable partition table.\"\n            fi\n            partition_count=$(awk 'NR > 1 && $1 ~ /^[0-9]+$/ { n++ } END { print n + 0 }' /tmp/danka-windows-image-partitions)\n            if [ \"$partition_count\" -lt 1 ]; then\n                disconnect_qcow\n                error_and_exit \"Windows image contains no disk partitions.\"\n            fi\n            if is_efi; then\n                partition_table_format=$(get_partition_table_format /dev/nbd0)\n                if [ \"$partition_table_format\" != \"gpt\" ] || ! parted -s /dev/nbd0 print | grep -Eiq '(^|[[:space:],])esp([[:space:],]|$)'; then\n                    disconnect_qcow\n                    error_and_exit \"VPS boots in UEFI mode, but this Windows image does not contain a GPT EFI System Partition.\"\n                fi\n            fi\n            disconnect_qcow\n\n            dd_qcow\n            modify_os_on_disk windows\n            ;;\n'''\ntrans = trans.replace(raw_case_anchor, container_case + raw_case_anchor, 1)\n\ntrans_path.write_text(trans, encoding=\"utf-8\")\nPY",
    "grep -Fq 'type=vhd' /root/reinstall.sh || { echo \"Dynamic VHD signature detection was not installed; aborting before reboot.\" >&2; exit 1; }\ngrep -Fq 'type=vhdx' /root/reinstall.sh || { echo \"VHDX signature detection was not installed; aborting before reboot.\" >&2; exit 1; }\ngrep -Fq 'vhd vhd.gzip vhd.xz vhd.zstd' /root/reinstall.sh || { echo \"VHD formats are not enabled in the DD validator; aborting before reboot.\" >&2; exit 1; }\ngrep -Fq 'vhdx vhdx.gzip vhdx.xz vhdx.zstd' /root/reinstall.sh || { echo \"VHDX formats are not enabled in the DD validator; aborting before reboot.\" >&2; exit 1; }\ngrep -Fq 'get_zstd_frame_content_size()' /root/reinstall.sh || { echo \"VHD/VHDX staging size preflight was not embedded; aborting before reboot.\" >&2; exit 1; }\ngrep -Fq 'vhd|vhdx)' /root/reinstall.sh || { echo \"VHD/VHDX QEMU block-image handler was not embedded; aborting before reboot.\" >&2; exit 1; }\ngrep -Fq 'partx -s /dev/nbd0' /root/reinstall.sh || { echo \"Source partition-table validation was not embedded; aborting before reboot.\" >&2; exit 1; }\ngrep -Fq 'stage_start_bytes' /root/reinstall.sh || { echo \"Staging overlap protection was not embedded; aborting before reboot.\" >&2; exit 1; }",
    `sed -i '/^[[:space:]]*save_password \\$initrd_dir\\/configs$/a\\        printf "%s" "\\$rdp_bootstrap_b64" > "\\$initrd_dir/configs/danka-password-windows-administrator-utf8-base64"' /root/reinstall.sh`,
    `sed -i '/curl -Lo \\\$initrd_dir\\/trans.sh \\\$confhome\\/trans.sh/a\\        [ -s "\\\$initrd_dir/trans.sh" ] || curl -fsSL -o "\\\$initrd_dir/trans.sh" "\\\$confhome/trans.sh"\\n        [ -s "\\\$initrd_dir/trans.sh" ] || { echo "Danka trans.sh download failed; aborting before initrd repack." >&2; exit 1; }\\n        python3 /root/reinstall-patch.py "\\\$initrd_dir/trans.sh"' /root/reinstall.sh`,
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
