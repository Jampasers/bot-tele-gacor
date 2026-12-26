import { randomInt } from "node:crypto";
import { createConnection, isIP } from "node:net";
import { Client } from "ssh2";
import { classifySshError, InstallerError, SSH_READINESS_DETAILS, type SshReadinessFailure } from "./installerError.js";
import { validateWindowsImageUrl, type WindowsBootMode } from "./windowsImages.js";

export { InstallerError } from "./installerError.js";

export interface VpsOs { key: string; name: string; family: "linux" | "windows"; image: string; windowsImageName?: string; }
const linux = (key: string, name: string, image: string): VpsOs => ({ key, name, image, family: "linux" });
const windows = (key: string, version: string): VpsOs => ({ key, name: `Windows Server ${version}`, family: "windows", image: "ubuntu-24-04-x64", windowsImageName: `Windows Server ${version} ServerStandard` });
const windowsClient = (key: string, name: string): VpsOs => ({ key, name, family: "windows", image: "ubuntu-24-04-x64", windowsImageName: name });
/** Local reference choices; actual availability is checked with DO before checkout/create. */
export const OS_CATALOG: Readonly<Record<string, VpsOs>> = Object.freeze({
    ubuntu22: linux("ubuntu22", "Ubuntu 22.04 LTS", "ubuntu-22-04-x64"),
    ubuntu24: linux("ubuntu24", "Ubuntu 24.04 LTS", "ubuntu-24-04-x64"),
    ubuntu26: linux("ubuntu26", "Ubuntu 26.04 LTS", "ubuntu-26-04-x64"),
    debian13: linux("debian13", "Debian 13", "debian-13-x64"),
    almalinux8: linux("almalinux8", "AlmaLinux 8", "almalinux-8-x64"),
    almalinux9: linux("almalinux9", "AlmaLinux 9", "almalinux-9-x64"),
    almalinux10: linux("almalinux10", "AlmaLinux 10", "almalinux-10-x64"),
    rocky8: linux("rocky8", "Rocky Linux 8", "rockylinux-8-x64"),
    rocky9: linux("rocky9", "Rocky Linux 9", "rockylinux-9-x64"),
    rocky10: linux("rocky10", "Rocky Linux 10", "rockylinux-10-x64"),
    centos9: linux("centos9", "CentOS Stream 9", "centos-stream-9-x64"),
    centos10: linux("centos10", "CentOS Stream 10", "centos-stream-10-x64"),
    fedora43: linux("fedora43", "Fedora 43", "fedora-43-x64"),
    fedora44: linux("fedora44", "Fedora 44", "fedora-44-x64"),
    windows2012r2: windows("windows2012r2", "2012 R2"), windows2016: windows("windows2016", "2016"),
    windows2019: windows("windows2019", "2019"), windows2022: windows("windows2022", "2022"),
    windows2025: windows("windows2025", "2025"), windows10: windowsClient("windows10", "Windows 10"),
    windows10atlas: windowsClient("windows10atlas", "Windows 10 Atlas"), windows10ghost: windowsClient("windows10ghost", "Windows 10 Ghost Spectre"),
    windows11atlas: windowsClient("windows11atlas", "Windows 11 Atlas"), windows11ghost: windowsClient("windows11ghost", "Windows 11 Ghost Spectre"),
});
const runtimeOs = new Map<string, VpsOs>();
export function registerOs(os: VpsOs): void { if (/^[a-z0-9][a-z0-9_-]{1,31}$/.test(os.key)) runtimeOs.set(os.key, os); }
export function getOs(key: string): VpsOs | undefined { return runtimeOs.get(key) ?? (Object.hasOwn(OS_CATALOG, key) ? OS_CATALOG[key] : undefined); }
export const INSTALLER_COMMIT = "6a0a2c9b3c678728fe63bc8bbb0ab82c86717830";

export function generatePassword(): string {
    const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnpqrstuvwxyz", "23456789", "!@#%+_-="];
    const alphabet = sets.join(""); const chars = sets.map((set) => set[randomInt(set.length)]!);
    while (chars.length < 24) chars.push(alphabet[randomInt(alphabet.length)]!);
    for (let i = chars.length - 1; i > 0; i--) { const j = randomInt(i + 1); [chars[i], chars[j]] = [chars[j]!, chars[i]!]; }
    return chars.join("");
}
function validatePassword(password: string): void {
    if (password.length < 16 || password.length > 128 || /[\r\n\0]/.test(password) || !/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/\d/.test(password) || !/[^A-Za-z0-9]/.test(password)) throw new InstallerError("validation");
}
export function getWallpaperJpegBase64(_customPath?: string): string | null { return null; }

function quote(value: string): string { return `'${value.replace(/'/g, "'\\''")}'`; }
function validIp(ip: string): void { if (!isIP(ip)) throw new InstallerError("validation"); }
function stateDirectory(orderId: string): string {
    if (!/^[A-Za-z0-9_-]{6,100}$/.test(orderId)) throw new InstallerError("validation");
    return `/root/.bot-tele-vps/${orderId}`;
}
export function buildUserData(password: string): string {
    validatePassword(password);
    return `#!/bin/bash
set -eu
printf '%s\\n' ${quote(`root:${password}`)} | chpasswd
passwd -u root || true
mkdir -p /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/00-password-login.conf <<'SSHCONFIG'
PasswordAuthentication yes
PermitRootLogin yes
SSHCONFIG
if [ -f /etc/ssh/sshd_config ]; then
  if grep -qE '^[# ]*PasswordAuthentication' /etc/ssh/sshd_config; then
    sed -i 's/^[# ]*PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config
  else echo 'PasswordAuthentication yes' >> /etc/ssh/sshd_config; fi
  if grep -qE '^[# ]*PermitRootLogin' /etc/ssh/sshd_config; then
    sed -i 's/^[# ]*PermitRootLogin.*/PermitRootLogin yes/' /etc/ssh/sshd_config
  else echo 'PermitRootLogin yes' >> /etc/ssh/sshd_config; fi
fi
/usr/sbin/sshd -t
systemctl restart ssh || systemctl restart sshd
`;
}

export interface SshRunInput { ip: string; password: string; username: string; command: string; stdin?: string; timeoutMs: number; mutation?: boolean; }
export interface SshRunResult { code: number | null; output: string; }
export type SshExecutor = (input: SshRunInput, signal?: AbortSignal) => Promise<SshRunResult>;
export interface InstallerDependencies {
    ssh?: SshExecutor;
    tcp?: (ip: string, port: number, signal?: AbortSignal) => Promise<boolean>;
    fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

/** Password stays in ssh2 memory; no local child process/CLI argument, debug logger, or raw error escapes. */
const executeSsh: SshExecutor = (input, signal) => new Promise((resolve, reject) => {
    validIp(input.ip);
    if (signal?.aborted) { reject(new InstallerError("cancelled")); return; }
    const client = new Client(); let finished = false; let connected = false; let output = "";
    const finish = (error?: InstallerError, result?: SshRunResult): void => {
        if (finished) return; finished = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); client.destroy();
        if (error) reject(error); else resolve(result!);
    };
    const abort = () => finish(new InstallerError("cancelled", input.mutation === true));
    const timer = setTimeout(() => finish(new InstallerError("timeout", input.mutation === true,
        connected ? "handshake_timeout" : "connection_timeout")), input.timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    client.on("connect", () => { connected = true; });
    client.on("ready", () => {
        client.exec(input.command, (error, stream) => {
            if (error) { finish(new InstallerError("ssh", input.mutation === true)); return; }
            const collect = (data: Buffer): void => { output = (output + data.toString("utf8")).slice(-65536); };
            stream.on("data", collect); stream.stderr.on("data", collect);
            stream.on("error", () => finish(new InstallerError("ssh", input.mutation === true)));
            stream.stderr.on("error", () => finish(new InstallerError("ssh", input.mutation === true)));
            stream.on("close", (code: number | null) => finish(undefined, { code, output }));
            if (input.stdin !== undefined) stream.end(input.stdin); else stream.end();
        });
    });
    client.on("error", (error: Error) => finish(classifySshError(error, input.mutation === true, connected)));
    client.on("close", () => finish(new InstallerError("ssh", input.mutation === true, "connection_reset")));
    try { client.connect({ host: input.ip, port: 22, username: input.username, password: input.password,
        readyTimeout: Math.min(input.timeoutMs, 20_000), keepaliveInterval: 10_000, keepaliveCountMax: 3 });
    } catch (error) { finish(classifySshError(error, input.mutation === true, connected)); }
});

export type SshReadiness = { ready: true; detail: string } | { ready: false; reason: SshReadinessFailure; detail: string };
export async function inspectSsh(input: { ip: string; password: string; username?: string; waitForCloudInit?: boolean }, signal?: AbortSignal, deps: InstallerDependencies = {}): Promise<SshReadiness> {
    if (signal?.aborted) throw new InstallerError("cancelled");
    const failed = (reason: SshReadinessFailure): SshReadiness => ({ ready: false, reason, detail: SSH_READINESS_DETAILS[reason] });
    try {
        const privilege = !input.username || input.username === "root" ? 'test "$(id -u)" = 0' : "sudo -n true";
        // Observe rather than block a worker on `cloud-init status --wait`. A DO
        // active status or even authenticated SSH can precede the Final stage.
        const command = `if ! ${privilege}; then printf '__VPS_SSH_PERMISSION__'; exit 1; fi\n`
            + (input.waitForCloudInit ? `if command -v cloud-init >/dev/null 2>&1; then
  cloud_state="$(cloud-init status 2>/dev/null || true)"
  case "$cloud_state" in
    *"status: done"*|*"status: degraded done"*) ;;
    *) printf '__VPS_CLOUD_INIT_PENDING__'; exit 0 ;;
  esac
fi
` : "") + "printf '__VPS_SSH_READY__'";
        const result = await (deps.ssh ?? executeSsh)({ ...input, username: input.username ?? "root", command, timeoutMs: 20_000 }, signal);
        if (signal?.aborted) throw new InstallerError("cancelled");
        if (result.code === 0 && result.output.includes("__VPS_SSH_READY__")) return { ready: true, detail: "Login SSH dan akses root/sudo berhasil diverifikasi." };
        if (result.output.includes("__VPS_CLOUD_INIT_PENDING__")) return failed("cloud_init");
        return failed("permission");
    } catch (error) {
        if (signal?.aborted || (error instanceof InstallerError && error.kind === "cancelled")) throw new InstallerError("cancelled");
        if (error instanceof InstallerError && error.kind === "validation") throw error;
        const safe = error instanceof InstallerError ? error : classifySshError(error);
        if (safe.kind === "authentication") return failed("authentication");
        if (safe.reason && Object.hasOwn(SSH_READINESS_DETAILS, safe.reason)) return failed(safe.reason as SshReadinessFailure);
        return failed(safe.kind === "timeout" ? "connection_timeout" : "ssh");
    }
}

export async function testSsh(input: { ip: string; password: string; username?: string }, signal?: AbortSignal, deps: InstallerDependencies = {}): Promise<boolean> {
    return (await inspectSsh(input, signal, deps)).ready;
}

export const MIN_INSTALL_DISK_BYTES = 50_000_000_000;
const targetDiskPattern = /^\/dev\/[A-Za-z0-9._-]+$/;

/** Inspect the physical disk backing /, not filesystem free space or attached data disks.
 * Reinstall replaces the OS, so all of this disk's capacity is available to Windows. */
export async function inspectInstallStorage(
    input: { ip: string; password: string; username?: string },
    signal?: AbortSignal,
    deps: InstallerDependencies = {},
): Promise<{ targetDisk: string; bytes: number }> {
    validIp(input.ip);
    if (signal?.aborted) throw new InstallerError("cancelled");
    const script = `set -eu
export LC_ALL=C
root_source=$(findmnt -n -o SOURCE -T /)
root_source=\${root_source%%\\[*}
case "$root_source" in /dev/*) ;; *) exit 1 ;; esac
disks=$(lsblk -srnpo NAME,TYPE "$root_source" | awk '$2 == "disk" {print $1}' | sort -u)
[ "$(printf '%s\\n' "$disks" | wc -l)" -eq 1 ] && [ -n "$disks" ]
bytes=$(lsblk -bdrn -o SIZE "$disks")
printf '__VPS_INSTALL_DISK__:%s:%s\\n' "$disks" "$bytes"
`;
    const result = await (deps.ssh ?? executeSsh)({ ...input, username: input.username ?? "root",
        command: input.username && input.username !== "root" ? "sudo -n bash -s" : "bash -s",
        stdin: script, timeoutMs: 20_000 }, signal);
    if (signal?.aborted) throw new InstallerError("cancelled");
    const markers = [...result.output.matchAll(/^__VPS_INSTALL_DISK__:(\/dev\/[A-Za-z0-9._-]+):([0-9]+)\r?$/gm)];
    const targetDisk = markers[0]?.[1] ?? "";
    const bytes = Number(markers[0]?.[2]);
    if (result.code !== 0 || markers.length !== 1 || !targetDiskPattern.test(targetDisk) || !Number.isSafeInteger(bytes) || bytes <= 0) {
        throw new InstallerError("validation", false, "storage_detection");
    }
    return { targetDisk, bytes };
}

export function parseWindowsBootMode(output: string): WindowsBootMode {
    const virtualization = output.match(/^\*\*VPS_VIRTUALIZATION\*\*:(lxc|openvz)\r?$/m)?.[1];
    if (virtualization) throw new InstallerError("validation", false, "unsupported_virtualization");
    const bootMode = output.match(/^\*\*VPS_BOOT_MODE\*\*:(efi|bios)\r?$/m)?.[1];
    if (bootMode !== "bios" && bootMode !== "efi") throw new InstallerError("validation", false, "boot_detection");
    return bootMode;
}

export async function selectWindowsImage(
    input: { ip: string; password: string; username?: string; candidates: readonly string[] },
    signal?: AbortSignal,
    deps: InstallerDependencies = {},
): Promise<string> {
    validIp(input.ip);
    const candidates = [...new Set(input.candidates.map(validateWindowsImageUrl))];
    if (!candidates.length) throw new InstallerError("validation", false, "image_unreachable");
    const script = `set -u
i=0
${candidates.map(url => `i=$((i+1))
set +e
curl --silent --show-error --location --fail --connect-timeout 5 --max-time 12 --range 0-0 --max-filesize 1048576 ${quote(url)} --output /dev/null
rc=$?
set -e
if [ "$rc" -eq 0 ] || [ "$rc" -eq 63 ]; then
  printf '__VPS_IMAGE_OK__:%s\\n' "$i"
  exit 0
fi`).join("\n")}
exit 1
`;
    const result = await (deps.ssh ?? executeSsh)({
        ip: input.ip,
        password: input.password,
        username: input.username ?? "root",
        command: input.username && input.username !== "root" ? "sudo -n bash -s" : "bash -s",
        stdin: script,
        timeoutMs: Math.min(60_000, Math.max(15_000, candidates.length * 15_000)),
    }, signal);
    const index = Number(result.output.match(/__VPS_IMAGE_OK__:(\d+)/)?.[1] ?? 0) - 1;
    if (result.code !== 0 || index < 0 || index >= candidates.length) throw new InstallerError("validation", false, "image_unreachable");
    return candidates[index]!;
}

/** Read-only Linux probe. It must run and be persisted before reinstall preparation. */
export async function detectWindowsBootMode(
    input: { ip: string; password: string; username?: string },
    signal?: AbortSignal,
    deps: InstallerDependencies = {},
): Promise<WindowsBootMode> {
    const command = `set -eu
if [ -d /sys/firmware/efi ]; then boot_mode=efi; else boot_mode=bios; fi
virtualization=unknown
if command -v systemd-detect-virt >/dev/null 2>&1; then
  virtualization=$(systemd-detect-virt 2>/dev/null || true)
  virtualization=$(printf '%s' "$virtualization" | head -n 1 | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_.-')
  [ -n "$virtualization" ] || virtualization=unknown
fi
if [ "$virtualization" = unknown ] && [ -d /proc/vz ]; then
  virtualization=openvz
elif [ "$virtualization" = unknown ] && [ -r /proc/1/environ ] && grep -aq 'container=lxc' /proc/1/environ; then
  virtualization=lxc
fi
printf '**VPS_BOOT_MODE**:%s\n' "$boot_mode"
printf '**VPS_VIRTUALIZATION**:%s\n' "$virtualization"
`;
    const result = await (deps.ssh ?? executeSsh)({ ip: input.ip, password: input.password, username: input.username ?? "root",
        command: input.username && input.username !== "root" ? "sudo -n bash -s" : "bash -s", stdin: command, timeoutMs: 20_000 }, signal);
    if (result.code !== 0) throw new InstallerError("ssh");
    return parseWindowsBootMode(result.output);
}

/** Only fixed machine markers/validated URLs are returned; installer text may contain passwords. */
export function redactInstallerOutput(value: string, secrets: readonly string[]): string {
    let result = value;
    for (const secret of secrets) if (secret) result = result.split(secret).join("[REDACTED]");
    return result.replace(/dop_v1_[A-Za-z0-9_-]+/g, "[REDACTED]");
}
export function extractInstallerLogUrl(text: string, ip: string): string | undefined {
    if (!isIP(ip)) return undefined;
    const host = isIP(ip) === 6 ? `[${ip}]` : ip;
    for (const match of text.matchAll(/http:\/\/(?:IP|\[[\da-fA-F:]+\]|[\d.]+)(?::\d+)?\/[A-Za-z0-9]{8}(?=$|[\s\x1b])/g)) {
        try {
            const url = new URL(match[0].replace(/^http:\/\/IP(?=[:/])/, `http://${host}`));
            if (url.hostname === host && (!url.port || Number(url.port) > 0)) return url.href;
        } catch { /* Ignore malformed installer output. */ }
    }
    return undefined;
}

/**
 * Upstream file(1) identifies a Microsoft VHD by its "conectix" signature.
 * reinstall.sh accepts VHD as a raw disk payload, but its file-type normalizer
 * does not currently map that Microsoft signature to raw. Apply a guarded,
 * idempotent compatibility patch before invoking reinstall.sh.
 */
/**
 * Upstream file(1) identifies a Microsoft VHD by its "conectix" signature.
 * reinstall.sh accepts VHD as a raw disk payload, but its file-type normalizer
 * does not currently map that Microsoft signature to raw. Apply a guarded,
 * idempotent compatibility patch before invoking reinstall.sh.
 */
export interface WindowsInstallInput { ip: string; password: string; username?: string; windowsPassword: string; os: string; orderId: string; bootMode: WindowsBootMode; imageUrl: string; targetDisk?: string; installChrome?: boolean; wallpaperPath?: string; wallpaperBase64?: string; wallpaperExtension?: "jpg" | "png" | "bmp"; wallpaperUrl?: string;
    /** The host (Linode) boots the kernel itself from an unpartitioned disk, so it must switch boot mode between install and first Windows boot. */
    hostManagedBoot?: boolean; }
export interface WindowsInstallResult { state: "prepared" | "running" | "failed"; logUrl?: string; errorDetail?: string; bootMode: WindowsBootMode; imageUrl: string; }
/**
 * Linode boots an unpartitioned ext4 disk with its own GRUB, which reads /boot/grub/grub.cfg from the disk.
 * reinstall.sh needs two things the empty MBR lacks: a disk id to find the disk again, and the text "GRUB"
 * in the boot code, or it decides the machine uses extlinux (not installed) and stops.
 * The first 1024 bytes of ext4 are unused, so the id, the marker and an empty partition table can go there safely.
 */
export function diskIdentityScript(disk: string): string {
    if (!targetDiskPattern.test(disk)) throw new InstallerError("validation");
    return `python3 - ${quote(disk)} <<'EOF_DISK_ID'
import os, sys
with open(sys.argv[1], 'r+b', buffering=0) as disk:
    head = disk.read(2048)
    marker = b'GRUB host-managed boot'
    if head[510:512] == b'\\x55\\xaa' and b'GRUB' in head[:440].upper():
        print('[PATCH] Disk already has an id and a GRUB marker')
    elif any(head[:512]) or head[1080:1082] != b'\\x53\\xef':
        raise SystemExit('Unpartitioned ext4 disk not recognised; refusing to write a disk id')
    else:
        sector = bytearray(512)
        sector[0:len(marker)] = marker
        sector[440:444] = os.urandom(3) + b'\\x01'
        sector[510:512] = b'\\x55\\xaa'
        disk.seek(0)
        disk.write(sector)
        os.fsync(disk.fileno())
        print('[PATCH] Disk id and GRUB marker written')
EOF_DISK_ID
`;
}
export async function launchWindows(input: WindowsInstallInput, signal?: AbortSignal, deps: InstallerDependencies = {}): Promise<WindowsInstallResult> {
    const os = getOs(input.os); validatePassword(input.windowsPassword); validIp(input.ip);
    if (os?.family !== "windows" || (input.bootMode !== "bios" && input.bootMode !== "efi")) throw new InstallerError("validation");
    if (input.targetDisk && !targetDiskPattern.test(input.targetDisk)) throw new InstallerError("validation");
    if (input.hostManagedBoot && !input.targetDisk) throw new InstallerError("validation");
    const imageUrl = validateWindowsImageUrl(input.imageUrl);
    const passwordBase64 = Buffer.from(input.windowsPassword, "utf8").toString("base64");
    const adminPasswordBase64 = Buffer.from(`${input.windowsPassword}AdministratorPassword`, "utf16le").toString("base64");
    const wallpaperInfo = (() => {
        const value = input.wallpaperBase64?.trim();
        if (!value || value.length > 11_200_000 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
        const decoded = Buffer.from(value, "base64");
        if (decoded.length > 8 * 1024 * 1024) return null;
        const isJpeg = decoded[0] === 0xff && decoded[1] === 0xd8 && decoded[2] === 0xff;
        const isPng = decoded[0] === 0x89 && decoded[1] === 0x50 && decoded[2] === 0x4e && decoded[3] === 0x47 && decoded[4] === 0x0d && decoded[5] === 0x0a && decoded[6] === 0x1a && decoded[7] === 0x0a;
        const isBmp = decoded[0] === 0x42 && decoded[1] === 0x4d;
        if (!isJpeg && !isPng && !isBmp) return null;
        return { value, extension: isPng ? "png" as const : isBmp ? "bmp" as const : "jpg" as const };
    })();
    const safeWallpaperUrl = (() => {
        const raw = input.wallpaperUrl?.trim();
        if (!raw) return null;
        try { return validateWindowsImageUrl(raw); } catch { return null; }
    })();
    const isLegacyChromeImage = /(?:win(?:dows)?|server)?[-_.]?2012(?:r2)?|Windows Server 2012|Windows [78](?:\.1)?(?![0-9])/i.test(`${os.name} ${imageUrl}`);
    const chromePreloadUrl = isLegacyChromeImage
        ? "https://dl.google.com/release2/chrome/juzaykgd5e6nyvk27fwtbrjgoa_109.0.5414.129/109.0.5414.129_chrome_installer.exe"
        : "https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi";
    const chromeLocalSource = isLegacyChromeImage ? "/root/chrome-109.exe" : "/root/google-chrome-enterprise.msi";
    const chromeAssetName = isLegacyChromeImage ? "chrome-109.exe" : "google-chrome-enterprise.msi";
    const chromeManifestName = isLegacyChromeImage ? "chrome-109.exe.sha256" : "google-chrome-enterprise.sha256";
    const directory = stateDirectory(input.orderId);
    const chromeBatPatch = input.installChrome === true ? `
chrome_bat_code = r'''    _bot_assets=\${BOT_TELE_CONFIG_ROOT:-/configs/bot-tele}
    _chrome_src="$_bot_assets/${chromeAssetName}"
    _chrome_manifest="$_bot_assets/${chromeManifestName}"
    _chrome_dst=$(get_path_in_correct_case "$os_dir/Windows/Temp/${chromeAssetName}")
    _chrome_dst_manifest=$(get_path_in_correct_case "$os_dir/Windows/Temp/${chromeManifestName}")
    if [ ! -f "$_chrome_src" ] || [ ! -f "$_chrome_manifest" ]; then
        error_and_exit "Requested Chrome package is missing from installer initrd."
    fi
    _bot_tele_chrome_expected=$(cat "$_chrome_manifest")
    if ! printf '%s\\n' "$_bot_tele_chrome_expected" | grep -Eq '^[0-9a-f]{64}$'; then
        error_and_exit "Requested Chrome checksum manifest is invalid."
    fi
    _chrome_hash=$(sha256sum < "$_chrome_src") || error_and_exit "Cannot read requested Chrome package."
    if [ "\${_chrome_hash%% *}" != "$_bot_tele_chrome_expected" ]; then
        error_and_exit "Requested Chrome package failed initrd checksum verification."
    fi
    mkdir -p "$(dirname "$_chrome_dst")"
    cp -f "$_chrome_src" "$_chrome_dst"
    cp -f "$_chrome_manifest" "$_chrome_dst_manifest"
    sync
    _chrome_hash=$(sha256sum < "$_chrome_dst") || error_and_exit "Cannot read copied Chrome package."
    if [ "\${_chrome_hash%% *}" != "$_bot_tele_chrome_expected" ]; then
        error_and_exit "Copied Chrome package failed checksum verification."
    fi
    _bot_tele_chrome_file=$_chrome_dst
    _bot_tele_chrome_manifest=$_chrome_dst_manifest

    cat << 'EOF_CHROME_PS1' > "$os_dir/windows-install-chrome.ps1"
$ErrorActionPreference = 'Stop'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072 } catch {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}
}

$osVer = [Environment]::OSVersion.Version
$productName = ''
try {
    $productName = [string]([Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', 'ProductName', ''))
} catch {}
$caption = ''
try {
    $caption = [string](Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue).Caption
} catch {}
$isLegacyServer = ($osVer.Major -lt 10) -or ($productName -match 'Server 2012|Windows 8|Windows 7|Server 2008') -or ($caption -match 'Server 2012 R2|Server 2012')

$cleanupFiles = @()
if ($isLegacyServer) {
    $file = Join-Path $env:WINDIR 'Temp\\chrome-109.exe'
    $manifest = Join-Path $env:WINDIR 'Temp\\chrome-109.exe.sha256'
    $usePreloaded = $false
    if ((Test-Path -LiteralPath $file) -and ((Get-Item -LiteralPath $file).Length -ge 10485760)) {
        if (Test-Path -LiteralPath $manifest) {
            $expectedHash = (Get-Content -LiteralPath $manifest -Raw).Trim().ToLowerInvariant()
            if ($expectedHash -match '^[0-9a-f]{64}$' -and ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() -eq $expectedHash)) {
                $usePreloaded = $true
            }
        } else {
            $usePreloaded = $true
        }
    }
    if (-not $usePreloaded) {
        $url = 'https://dl.google.com/release2/chrome/juzaykgd5e6nyvk27fwtbrjgoa_109.0.5414.129/109.0.5414.129_chrome_installer.exe'
        $downloaded = $false
        $lastDownloadErr = $null
        for ($dlTry = 1; $dlTry -le 4; $dlTry++) {
            try {
                Invoke-WebRequest -UseBasicParsing -TimeoutSec 180 -Uri $url -OutFile $file -ErrorAction Stop
                if ((Test-Path -LiteralPath $file) -and ((Get-Item -LiteralPath $file).Length -ge 10485760)) {
                    $downloaded = $true
                    break
                }
            } catch {
                $lastDownloadErr = $_
            }
            Start-Sleep -Seconds 5
        }
        if (-not $downloaded) {
            if ($lastDownloadErr) { throw $lastDownloadErr }
            throw 'Chrome 109 download failed or was incomplete'
        }
    }
    $cleanupFiles += $file
    if (Test-Path -LiteralPath $manifest) { $cleanupFiles += $manifest }
    $proc = Start-Process -FilePath $file -ArgumentList '--system-level','--do-not-launch-chrome' -PassThru
    $null = $proc.Handle
    if (-not $proc.WaitForExit(300000)) {
        try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
        throw 'Chrome 109 installer timed out after 300 seconds'
    }
    if ($proc.ExitCode -ne 0 -and $proc.ExitCode -ne 3010) {
        throw "Chrome 109 installer failed with exit code $($proc.ExitCode)"
    }
} else {
    $outMsi = Join-Path $env:WINDIR 'Temp\\google-chrome-enterprise.msi'
    $manifest = Join-Path $env:WINDIR 'Temp\\google-chrome-enterprise.sha256'
    if (Test-Path -LiteralPath $outMsi) {
        if ((Get-Item -LiteralPath $outMsi).Length -lt 10485760) { throw 'Preloaded Chrome MSI is incomplete' }
        if (-not (Test-Path -LiteralPath $manifest)) { throw 'Preloaded Chrome MSI checksum manifest is missing' }
        $expectedHash = (Get-Content -LiteralPath $manifest -Raw).Trim().ToLowerInvariant()
        if ($expectedHash -notmatch '^[0-9a-f]{64}$') { throw 'Preloaded Chrome MSI checksum manifest is invalid' }
        if ((Get-FileHash -LiteralPath $outMsi -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedHash) { throw 'Preloaded Chrome MSI checksum mismatch' }
    } else {
        $msiUrl = 'https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi'
        Invoke-WebRequest -UseBasicParsing -TimeoutSec 240 -Uri $msiUrl -OutFile $outMsi -ErrorAction Stop
        if ((Get-Item -LiteralPath $outMsi).Length -lt 10485760) { throw 'Downloaded Chrome MSI is incomplete' }
    }
    $cleanupFiles += $outMsi
    if (Test-Path -LiteralPath $manifest) { $cleanupFiles += $manifest }

    for ($setupWait = 0; $setupWait -lt 15; $setupWait++) {
        $setupInProg = [Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\\SYSTEM\\Setup', 'SystemSetupInProgress', 0)
        if ($setupInProg -ne 1) { break }
        Start-Sleep -Seconds 3
    }

    Start-Service msiserver -ErrorAction SilentlyContinue
    $log = Join-Path $env:WINDIR 'Temp\\chrome-msi-install.log'
    $exitCode = -1
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        Start-Service msiserver -ErrorAction SilentlyContinue
        $proc = Start-Process msiexec.exe -ArgumentList "/i \`"$outMsi\`" /qn /norestart /L*V \`"$log\`"" -PassThru
        $null = $proc.Handle
        if (-not $proc.WaitForExit(300000)) {
            try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
            throw 'Chrome MSI timed out after 300 seconds'
        }
        $exitCode = $proc.ExitCode
        if ($exitCode -eq 0 -or $exitCode -eq 3010) { break }
        if ($exitCode -eq 1618 -or $exitCode -eq 1601 -or $exitCode -eq 1642) {
            Start-Sleep -Seconds 10
            continue
        }
        break
    }
    if ($exitCode -ne 0 -and $exitCode -ne 3010) {
        throw "Chrome MSI failed with exit code $exitCode"
    }
}

$pf = [Environment]::GetFolderPath('ProgramFiles')
$pfx = [Environment]::GetFolderPath('ProgramFilesX86')
$chromePaths = @(
    (Join-Path $pf 'Google\\Chrome\\Application\\chrome.exe'),
    (Join-Path $pfx 'Google\\Chrome\\Application\\chrome.exe')
)
$chromeExe = $chromePaths | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
if (-not $chromeExe) {
    try {
        $appPath = [string]([Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe', '', ''))
        if ($appPath -and (Test-Path -LiteralPath $appPath)) { $chromeExe = $appPath }
    } catch {}
}
if (-not $chromeExe) { throw 'Chrome executable was not found after install' }

$desktopDir = [Environment]::GetFolderPath('CommonDesktopDirectory')
if (-not ($desktopDir -and (Test-Path -LiteralPath $desktopDir))) {
    $desktopDir = Join-Path $env:SystemDrive 'Users\\Administrator\\Desktop'
}
if ($desktopDir -and (Test-Path -LiteralPath $desktopDir)) {
    $link = Join-Path $desktopDir 'Google Chrome.lnk'
    if (-not (Test-Path -LiteralPath $link)) {
        try {
            $wsh = New-Object -ComObject WScript.Shell
            $sc = $wsh.CreateShortcut($link)
            $sc.TargetPath = $chromeExe
            $sc.Save()
        } catch {}
    }
}

Set-Content -LiteralPath (Join-Path $env:SystemRoot 'bot-tele-chrome-ready') -Value 'ready' -Encoding Ascii
foreach ($cf in $cleanupFiles) {
    if ($cf -and (Test-Path -LiteralPath $cf)) {
        Remove-Item -LiteralPath $cf -Force -ErrorAction SilentlyContinue
    }
}
EOF_CHROME_PS1
    cat << 'EOF_CHROME_INSTALL' > "$os_dir/windows-install-chrome.bat"
@echo off
setlocal EnableExtensions
if exist "%SystemRoot%\\bot-tele-chrome-ready" (
    schtasks /Delete /TN "DankaChromeBootstrap" /F >nul 2>&1
    schtasks /Delete /TN "DankaChromeRetry" /F >nul 2>&1
    del "%SystemDrive%\\windows-install-chrome.ps1" >nul 2>&1
    del "%~f0" >nul 2>&1
    exit /b 0
)
set "CHROME_TRIES_FILE=%SystemRoot%\\Temp\\bot-tele-chrome-tries"
if not exist "%SystemRoot%\\Temp" mkdir "%SystemRoot%\\Temp" >nul 2>&1
echo try>>"%CHROME_TRIES_FILE%"
powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SystemDrive%\\windows-install-chrome.ps1" >> "%SystemDrive%\\windows-setup.log" 2>&1
if exist "%SystemRoot%\\bot-tele-chrome-ready" (
    schtasks /Delete /TN "DankaChromeBootstrap" /F >nul 2>&1
    schtasks /Delete /TN "DankaChromeRetry" /F >nul 2>&1
    del "%CHROME_TRIES_FILE%" >nul 2>&1
    del "%SystemDrive%\\windows-install-chrome.ps1" >nul 2>&1
    del "%~f0" >nul 2>&1
    exit /b 0
)
for /f %%C in ('find /c /v "" ^< "%CHROME_TRIES_FILE%" 2^>nul') do if %%C GEQ 6 (
    schtasks /Delete /TN "DankaChromeRetry" /F >nul 2>&1
)
exit /b 1
EOF_CHROME_INSTALL
    _chrome_win_dir=$(get_path_in_correct_case "$os_dir/Windows")
    printf 'ready' > "$_chrome_win_dir/bot-tele-chrome-required"
    unix2dos "$os_dir/windows-install-chrome.ps1" 2>/dev/null || true
    unix2dos "$os_dir/windows-install-chrome.bat" 2>/dev/null || true
    # Chrome is intentionally NOT a standalone GPO startup entry. The final
    # RDP bootstrap invokes it after RDP/networking are up and schedules retries
    # if Windows Setup temporarily blocks MSI or downloads.
'''
` : "";
    const legacyWallpaper = getWallpaperJpegBase64(input.wallpaperPath);
    const wallpaperB64 = wallpaperInfo?.value ?? legacyWallpaper;
    const wallpaperExt = wallpaperInfo?.extension ?? "jpg";
    const hasWallpaperConfig = Boolean(wallpaperB64 || safeWallpaperUrl);
    const wallpaperScript = wallpaperB64 ? `
cat << 'EOF_WALLPAPER_B64' | base64 -d > /root/wallpaper.${wallpaperExt}
${wallpaperB64}
EOF_WALLPAPER_B64
chmod 644 /root/wallpaper.${wallpaperExt}
` : safeWallpaperUrl ? `
rm -f /root/wallpaper.download /root/wallpaper.jpg /root/wallpaper.png /root/wallpaper.bmp
if curl --silent --show-error --location --fail --retry 3 --retry-delay 2 --connect-timeout 15 --max-time 60 \\
  -A 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' \\
  -H 'Accept: image/*,*/*;q=0.8' --max-filesize 8388608 -o /root/wallpaper.download ${quote(safeWallpaperUrl)}; then
  python3 - <<'EOF_WP_DETECT'
import os
src = '/root/wallpaper.download'
if os.path.exists(src) and os.path.getsize(src) <= 8 * 1024 * 1024:
    with open(src, 'rb') as f:
        head = f.read(16)
    ext = None
    if head.startswith(b'\\xff\\xd8\\xff'):
        ext = 'jpg'
    elif head.startswith(b'\\x89PNG\\r\\n\\x1a\\n'):
        ext = 'png'
    elif head.startswith(b'BM'):
        ext = 'bmp'
    if ext:
        os.replace(src, f'/root/wallpaper.{ext}')
        print(f'[PATCH] Wallpaper downloaded on VPS ({ext})')
EOF_WP_DETECT
fi
rm -f /root/wallpaper.download
` : "";
    // mkdir is the durable remote claim. An uncertain attempt is inspected, never executed a second time.
    // Caller must persist INSTALLING before calling and must never return here after scheduling reboot.
    const script = `set -eu
umask 077
state=${quote(directory)}
mkdir -p /root/.bot-tele-vps
if ! mkdir "$state" 2>/dev/null; then
  if [ -f "$state/prepared" ]; then echo __VPS_PREPARED__; exit 0;
  elif [ -f "$state/failed" ]; then rm -f "$state/failed";
  else echo __VPS_RUNNING__; exit 0; fi
fi
trap 'touch "$state/failed"' EXIT
# Cloud-init was already covered by VPS preflight; do not block installer preparation here.
for i in $(seq 1 30); do
  if fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1 || fuser /var/lib/apt/lists/lock >/dev/null 2>&1; then
    sleep 2
  else
    break
  fi
done
# Image reachability was already validated by selectWindowsImage() immediately before this step.
${input.installChrome === true ? `
CHROME_PKG_URL=${quote(chromePreloadUrl)}
rm -f /root/google-chrome-enterprise.msi /root/chrome-109.exe
if ! curl --silent --show-error --location --fail --retry 4 --retry-delay 2 --connect-timeout 15 --max-time 180 \\
  -o ${quote(chromeLocalSource)} "$CHROME_PKG_URL"; then
  echo __VPS_CHROME_PACKAGE_UNREACHABLE__
  exit 1
fi
chrome_size=$(wc -c < ${quote(chromeLocalSource)})
if [ "$chrome_size" -lt 10485760 ]; then
  echo __VPS_CHROME_PACKAGE_INVALID__
  exit 1
fi
echo "[PATCH] Chrome package preloaded (${chromeAssetName}): $chrome_size bytes"
` : ""}
COMMIT=${quote(INSTALLER_COMMIT)}
if ! curl --connect-timeout 20 --max-time 180 -fLo /root/reinstall.sh "https://raw.githubusercontent.com/bin456789/reinstall/$COMMIT/reinstall.sh"; then
    echo "[PATCH] Pinned reinstall commit $COMMIT is unavailable; falling back to upstream main"
    COMMIT=main
    curl --connect-timeout 20 --max-time 180 -fLo /root/reinstall.sh "https://raw.githubusercontent.com/bin456789/reinstall/main/reinstall.sh"
fi
sed -i "/^confhome=/s|/main$|/$COMMIT|" /root/reinstall.sh
sed -i "/^confhome_cn=/s|/main$|/$COMMIT|" /root/reinstall.sh
sed -i 's/command curl --insecure /command curl /' /root/reinstall.sh
chmod 700 /root/reinstall.sh
python3 - <<'EOF_PATCH_MICROSOFT_VHD'
from pathlib import Path

p = Path('/root/reinstall.sh')
s = p.read_text(encoding='utf-8')

needle = "-e 's/^Zstandard/zstd/i' " + chr(92)
rule = "-e 's/^Microsoft.*/raw/i' " + chr(92)

if rule not in s:
    if s.count(needle) != 1:
        raise SystemExit('reinstall.sh type-normalization anchor changed; refusing unsafe patch')
    s = s.replace(needle, rule + chr(10) + needle, 1)
    p.write_text(s, encoding='utf-8')
    print('[PATCH] Microsoft VHD signature normalized to raw')
else:
    print('[PATCH] Microsoft VHD signature rule already present')

verify = "-e 's/^Microsoft.*/raw/i' " + chr(92)
if verify not in p.read_text(encoding='utf-8'):
    raise SystemExit('Microsoft VHD type rule was not installed in reinstall.sh')
print('[PATCH] Verified Microsoft VHD type rule in reinstall.sh')
EOF_PATCH_MICROSOFT_VHD

${wallpaperScript}
cat << 'EOF_PATCH_PY' > /root/patch_trans.py
import hashlib
import os
import shutil
import sys

trans_path = sys.argv[1]
initrd_dir = os.path.dirname(trans_path)
assets_dir = os.path.join(initrd_dir, 'configs', 'bot-tele')
os.makedirs(assets_dir, exist_ok=True)
if ${hasWallpaperConfig ? "True" : "False"}:
    for wp_ext in ('jpg', 'png', 'bmp'):
        wp_source = f'/root/wallpaper.{wp_ext}'
        if os.path.exists(wp_source):
            shutil.copyfile(wp_source, os.path.join(assets_dir, f'wallpaper.{wp_ext}'))
            break
if ${input.installChrome === true ? "True" : "False"}:
    chrome_source = '${chromeLocalSource}'
    if not os.path.exists(chrome_source):
        raise SystemExit('Requested Chrome package is missing before initrd packing')
    def chrome_sha256(file_path):
        digest = hashlib.sha256()
        with open(file_path, 'rb') as package:
            for chunk in iter(lambda: package.read(1024 * 1024), b''):
                digest.update(chunk)
        return digest.hexdigest()
    chrome_expected = chrome_sha256(chrome_source)
    chrome_asset = os.path.join(assets_dir, '${chromeAssetName}')
    shutil.copyfile(chrome_source, chrome_asset)
    if chrome_sha256(chrome_asset) != chrome_expected:
        raise SystemExit('Chrome package failed checksum verification before initrd packing')
    with open(os.path.join(assets_dir, '${chromeManifestName}'), 'w', encoding='ascii', newline='\\n') as manifest:
        manifest.write(chrome_expected + '\\n')

with open(trans_path, 'r', encoding='utf-8') as f:
    lines = f.read().splitlines()

new_lines = []
bats_found = False
gpo_found = False
wallpaper_copy_code = r'''    _bot_assets=\${BOT_TELE_CONFIG_ROOT:-/configs/bot-tele}
    _wp_src=""
    _wp_ext=""
    for _ext in jpg png bmp; do
        if [ -f "$_bot_assets/wallpaper.$_ext" ]; then _wp_src="$_bot_assets/wallpaper.$_ext"; _wp_ext="$_ext"; break; fi
    done
    if [ -n "$_wp_src" ]; then
        wallpaper_win_dir=$(get_path_in_correct_case "$os_dir/Windows")
        if [ -d "$wallpaper_win_dir" ]; then
            cp -f "$_wp_src" "$wallpaper_win_dir/bot-tele-wallpaper.$_wp_ext" 2>/dev/null || true
            _wp_danka_dir=$(get_path_in_correct_case "$wallpaper_win_dir/Web/Wallpaper/Danka")
            mkdir -p "$_wp_danka_dir" 2>/dev/null || true
            cp -f "$_wp_src" "$_wp_danka_dir/wallpaper.$_wp_ext" 2>/dev/null || true
        fi
    fi'''
password_bat_code = r'''    cat << 'EOF_PASSWORD_PS1' > "$os_dir/windows-set-admin-password.ps1"
$ErrorActionPreference = 'Stop'
$passwordBytes = [Convert]::FromBase64String('${passwordBase64}')
try {
    $password = [Text.Encoding]::UTF8.GetString($passwordBytes)
    $lastError = $null
    for ($attempt = 1; $attempt -le 10; $attempt++) {
        try {
            $administrator = $null
            if (Get-Command Get-LocalUser -ErrorAction SilentlyContinue) {
                $administrator = Get-LocalUser | Where-Object { $_.SID.Value -like '*-500' } | Select-Object -First 1
            }
            if (-not $administrator) {
                $administrator = Get-WmiObject Win32_UserAccount -Filter "LocalAccount=True" | Where-Object { $_.SID -like '*-500' } | Select-Object -First 1
            }
            if (-not $administrator) { throw 'Built-in administrator account was not found' }
            if (Get-Command Set-LocalUser -ErrorAction SilentlyContinue) {
                $secure = ConvertTo-SecureString $password -AsPlainText -Force
                Set-LocalUser -Name $administrator.Name -Password $secure -PasswordNeverExpires $true
                Enable-LocalUser -Name $administrator.Name -ErrorAction SilentlyContinue
            } else {
                $account = [ADSI]("WinNT://" + $env:COMPUTERNAME + "/" + $administrator.Name + ",user")
                $account.SetPassword($password)
                $flags = [int]$account.Get('UserFlags')
                $account.Put('UserFlags', (($flags -band (-bnot 2)) -bor 65536))
                $account.SetInfo()
            }
            & net accounts /lockoutthreshold:0 2>&1 | Out-Null
            exit 0
        } catch {
            $lastError = $_
            Start-Sleep -Seconds 2
        }
    }
    throw $lastError
} finally {
    if ($passwordBytes) { [Array]::Clear($passwordBytes, 0, $passwordBytes.Length) }
    $password = $null
}
EOF_PASSWORD_PS1
    cat << 'EOF_PASSWORD_BAT' > "$os_dir/windows-set-admin-password.bat"
@echo off
del "%SystemRoot%\\bot-tele-password-ready" >nul 2>&1
powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SystemDrive%\\windows-set-admin-password.ps1" >> "%SystemDrive%\\windows-setup.log" 2>&1
if errorlevel 1 exit /b 1
echo ready>"%SystemRoot%\\bot-tele-password-ready"
del "%SystemDrive%\\windows-set-admin-password.ps1" >nul 2>&1
del "%~f0" >nul 2>&1
EOF_PASSWORD_BAT
    unix2dos "$os_dir/windows-set-admin-password.ps1" 2>/dev/null || true
    unix2dos "$os_dir/windows-set-admin-password.bat" 2>/dev/null || true
'''
fix_bat_code = r'''    cat << 'EOF_RDP_FIX' > "$os_dir/windows-fix-rdp.bat"
@echo off
setlocal EnableExtensions
if exist "%SystemRoot%\\bot-tele-rdp-ready" exit /b 0
powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$c=@(Get-WmiObject Win32_Process -EA SilentlyContinue | Where-Object { $_.Name -ieq 'cmd.exe' -and $_.CommandLine -like '*windows-fix-rdp.bat*' } | Sort-Object CreationDate); if ($c.Count -gt 1) { $me=Get-WmiObject Win32_Process -Filter ('ProcessId='+$PID) -EA SilentlyContinue; if ($me -and $c[0].ProcessId -ne $me.ParentProcessId) { exit 1 } }" >nul 2>&1
if errorlevel 1 exit /b 0
set "BOT_TELE_LOG=%SystemDrive%\\windows-setup.log"
echo [%date% %time%] bot-tele critical bootstrap start>>"%BOT_TELE_LOG%"

rem CRITICAL: expose RDP before any network, password, Chrome, or optimization work.
rem A slow/failed first-boot customization must never be allowed to hide port 3389.
reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server" /v fDenyTSConnections /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp" /v UserAuthentication /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp" /v SecurityLayer /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp" /v fDisableClip /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp" /v fDisableCdm /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services" /v fDisableClip /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services" /v fDisableCdm /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run" /v RdpClip /t REG_SZ /d "C:\\Windows\\System32\\rdpclip.exe" /f >nul 2>&1
sc config cbdhsvc start= demand >nul 2>&1
reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System\\CredSSP\\Parameters" /v AllowEncryptionOracle /t REG_DWORD /d 2 /f >nul 2>&1
netsh advfirewall firewall set rule group="remote desktop" new enable=Yes >nul 2>&1
netsh advfirewall firewall add rule name="Allow-RDP-TCP" dir=in action=allow protocol=TCP localport=3389 >nul 2>&1
netsh advfirewall firewall add rule name="Allow-RDP-UDP" dir=in action=allow protocol=UDP localport=3389 >nul 2>&1
sc config TermService start= auto >nul 2>&1
set /a BOT_TELE_RDP_TRY=0
:BOT_TELE_RDP_START
sc start TermService >nul 2>&1
sc query TermService | findstr /I "STATE.*RUNNING" >nul 2>&1
if not errorlevel 1 goto BOT_TELE_RDP_UP
set /a BOT_TELE_RDP_TRY+=1
if %BOT_TELE_RDP_TRY% GEQ 20 goto BOT_TELE_RDP_PENDING
timeout /t 2 /nobreak >nul 2>&1
goto BOT_TELE_RDP_START
:BOT_TELE_RDP_UP
echo [%date% %time%] bot-tele RDP service is running; continuing first-boot setup>>"%BOT_TELE_LOG%"
echo ready>"%SystemRoot%\\bot-tele-rdp-port-enabled"
goto BOT_TELE_RDP_SETUP
:BOT_TELE_RDP_PENDING
echo [%date% %time%] WARNING: TermService is not running yet; continuing setup>>"%BOT_TELE_LOG%"
:BOT_TELE_RDP_SETUP

rem Configure networking for every generated netconf script (e.g. multi-NIC VPS
rem such as DigitalOcean eth0 public + eth1 private). Avoid overwriting eth0
rem with a secondary interface that has no default gateway.
for %%F in ("%SystemDrive%\\windows-set-netconf-*.bat") do if exist "%%~fF" call :BOT_TELE_APPLY_NETCONF "%%~fF"
goto BOT_TELE_NETCONF_DONE

:BOT_TELE_APPLY_NETCONF
set "BOT_TELE_NC_FILE=%~1"
set "mac_addr="
set "ipv4_addr="
set "ipv4_gateway="
set "ipv4_dns1="
set "ipv4_dns2="
set "ipv6_addr="
set "ipv6_gateway="
set "ipv6_dns1="
set "ipv6_dns2="
for /f "tokens=1,* delims==" %%A in ('findstr /b /c:"set mac_addr=" "%BOT_TELE_NC_FILE%"') do set "mac_addr=%%B"
for /f "tokens=1,* delims==" %%A in ('findstr /b /c:"set ipv4_addr=" "%BOT_TELE_NC_FILE%"') do set "ipv4_addr=%%B"
for /f "tokens=1,* delims==" %%A in ('findstr /b /c:"set ipv4_gateway=" "%BOT_TELE_NC_FILE%"') do set "ipv4_gateway=%%B"
for /f "tokens=1,* delims==" %%A in ('findstr /b /c:"set ipv4_dns1=" "%BOT_TELE_NC_FILE%"') do set "ipv4_dns1=%%B"
for /f "tokens=1,* delims==" %%A in ('findstr /b /c:"set ipv4_dns2=" "%BOT_TELE_NC_FILE%"') do set "ipv4_dns2=%%B"
for /f "tokens=1,* delims==" %%A in ('findstr /b /c:"set ipv6_addr=" "%BOT_TELE_NC_FILE%"') do set "ipv6_addr=%%B"
for /f "tokens=1,* delims==" %%A in ('findstr /b /c:"set ipv6_gateway=" "%BOT_TELE_NC_FILE%"') do set "ipv6_gateway=%%B"
for /f "tokens=1,* delims==" %%A in ('findstr /b /c:"set ipv6_dns1=" "%BOT_TELE_NC_FILE%"') do set "ipv6_dns1=%%B"
for /f "tokens=1,* delims==" %%A in ('findstr /b /c:"set ipv6_dns2=" "%BOT_TELE_NC_FILE%"') do set "ipv6_dns2=%%B"
if not defined ipv4_addr if not defined ipv6_addr exit /b 0
set "BOT_TELE_IFINDEX="
set /a BOT_TELE_NIC_TRY=0
:BOT_TELE_NIC_FIND
rem Pipes inside the quoted PowerShell command must remain unescaped; CMD
rem preserves a caret there and PowerShell treats it as a positional argument.
if defined mac_addr (
    for /f %%I in ('powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$m=('%mac_addr%'.Trim() -replace '[:-]','').ToUpperInvariant(); Get-NetAdapter -IncludeHidden -ErrorAction SilentlyContinue | Where-Object { (($_.MacAddress -replace '[:-]','').ToUpperInvariant()) -eq $m } | Select-Object -First 1 -ExpandProperty ifIndex"') do set "BOT_TELE_IFINDEX=%%I"
)
if not defined BOT_TELE_IFINDEX if not defined mac_addr (
    for /f %%I in ('powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.HardwareInterface -and $_.Status -ne 'Disabled' } | Sort-Object ifIndex | Select-Object -First 1 -ExpandProperty ifIndex"') do set "BOT_TELE_IFINDEX=%%I"
)
if defined BOT_TELE_IFINDEX goto BOT_TELE_NIC_FOUND
set /a BOT_TELE_NIC_TRY+=1
if %BOT_TELE_NIC_TRY% GEQ 10 goto BOT_TELE_NIC_FALLBACK
timeout /t 2 /nobreak >nul 2>&1
goto BOT_TELE_NIC_FIND
:BOT_TELE_NIC_FALLBACK
for /f %%I in ('powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.HardwareInterface -and $_.Status -ne 'Disabled' } | Sort-Object ifIndex | Select-Object -First 1 -ExpandProperty ifIndex"') do set "BOT_TELE_IFINDEX=%%I"
:BOT_TELE_NIC_FOUND
if not defined BOT_TELE_IFINDEX (
    echo [%date% %time%] bot-tele fast netconf could not resolve target adapter for %BOT_TELE_NC_FILE%; continuing setup>>"%BOT_TELE_LOG%"
    exit /b 0
)
if defined ipv4_addr if defined ipv4_gateway (
    echo [%date% %time%] bot-tele fast netconf ifIndex=%BOT_TELE_IFINDEX% ip=%ipv4_addr%>>"%BOT_TELE_LOG%"
    netsh interface ipv4 set address name=%BOT_TELE_IFINDEX% static %ipv4_addr% gateway=%ipv4_gateway% gwmetric=0 >>"%BOT_TELE_LOG%" 2>&1
    if defined ipv4_dns1 netsh interface ipv4 set dnsservers name=%BOT_TELE_IFINDEX% static %ipv4_dns1% primary validate=no >>"%BOT_TELE_LOG%" 2>&1
    if defined ipv4_dns2 netsh interface ipv4 add dnsservers name=%BOT_TELE_IFINDEX% %ipv4_dns2% index=2 validate=no >>"%BOT_TELE_LOG%" 2>&1
)
if defined ipv6_addr if defined ipv6_gateway (
    echo [%date% %time%] bot-tele fast netconf6 ifIndex=%BOT_TELE_IFINDEX% ip6=%ipv6_addr%>>"%BOT_TELE_LOG%"
    netsh interface ipv6 set address %BOT_TELE_IFINDEX% %ipv6_addr% >>"%BOT_TELE_LOG%" 2>&1
    netsh interface ipv6 add route prefix=::/0 %BOT_TELE_IFINDEX% %ipv6_gateway% >>"%BOT_TELE_LOG%" 2>&1
    if defined ipv6_dns1 netsh interface ipv6 set dnsservers name=%BOT_TELE_IFINDEX% static %ipv6_dns1% primary validate=no >>"%BOT_TELE_LOG%" 2>&1
    if defined ipv6_dns2 netsh interface ipv6 add dnsservers name=%BOT_TELE_IFINDEX% %ipv6_dns2% index=2 validate=no >>"%BOT_TELE_LOG%" 2>&1
)
exit /b 0
:BOT_TELE_NETCONF_DONE

rem RDP is already enabled. Password/Wallpaper/Chrome are applied after netconf.
if not exist "%SystemRoot%\\bot-tele-password-ready" (
    if exist "%SystemDrive%\\windows-set-admin-password.bat" call "%SystemDrive%\\windows-set-admin-password.bat"
)
if exist "%SystemDrive%\\windows-set-wallpaper.bat" call "%SystemDrive%\\windows-set-wallpaper.bat" >> "%BOT_TELE_LOG%" 2>&1
${input.installChrome === true ? `if exist "%SystemRoot%\\bot-tele-chrome-required" if not exist "%SystemRoot%\\bot-tele-chrome-ready" (\n    if exist "%SystemDrive%\\windows-install-chrome.bat" call "%SystemDrive%\\windows-install-chrome.bat"\n)\n` : ""}rem Re-assert the critical RDP settings after customization scripts.
reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server" /v fDenyTSConnections /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp" /v UserAuthentication /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp" /v SecurityLayer /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp" /v fDisableClip /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp" /v fDisableCdm /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services" /v fDisableClip /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services" /v fDisableCdm /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run" /v RdpClip /t REG_SZ /d "C:\\Windows\\System32\\rdpclip.exe" /f >nul 2>&1
netsh advfirewall firewall add rule name="Allow-RDP-TCP" dir=in action=allow protocol=TCP localport=3389 >nul 2>&1
sc config TermService start= auto >nul 2>&1
sc start TermService >nul 2>&1
echo [%date% %time%] bot-tele prerequisites completed; RDP settings re-asserted>>"%BOT_TELE_LOG%"

echo [%date% %time%] bot-tele prerequisites ready; enabling RDP>>"%BOT_TELE_LOG%"
rem Nonaktifkan keharusan tekan Ctrl+Alt+Del saat login
reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System" /v DisableCAD /t REG_DWORD /d 1 /f
reg add "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon" /v DisableCAD /t REG_DWORD /d 1 /f
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services" /v fDisableWallpaper /t REG_DWORD /d 0 /f >nul 2>&1
rem Nonaktifkan Account Lockout agar akun Administrator tidak terkunci saat banyak percobaan login RDP gagal
net accounts /lockoutthreshold:0 >nul 2>&1


rem ========================================================
rem OPTIMASI & DEBLOAT WINDOWS VPS (HEMAT RAM & RESOURCE)
rem ========================================================

rem 1. Nonaktifkan Windows Defender / Antivirus & SmartScreen
powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Set-MpPreference -DisableRealtimeMonitoring \$true -DisableBehaviorMonitoring \$true -DisableIOAVProtection \$true -DisableScriptScanning \$true" >nul 2>&1
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows Defender" /v DisableAntiSpyware /t REG_DWORD /d 1 /f
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows Defender" /v DisableAntiVirus /t REG_DWORD /d 1 /f
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows Defender\\Real-Time Protection" /v DisableRealtimeMonitoring /t REG_DWORD /d 1 /f
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows Defender\\Real-Time Protection" /v DisableBehaviorMonitoring /t REG_DWORD /d 1 /f
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows Defender\\Real-Time Protection" /v DisableOnAccessProtection /t REG_DWORD /d 1 /f
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows Defender\\Real-Time Protection" /v DisableScanOnRealtimeEnable /t REG_DWORD /d 1 /f
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows Defender\\Real-Time Protection" /v DisableIOAVProtection /t REG_DWORD /d 1 /f
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\System" /v EnableSmartScreen /t REG_DWORD /d 0 /f
reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer" /v SmartScreenEnabled /t REG_SZ /d "Off" /f
sc config WinDefend start= disabled >nul 2>&1
sc stop WinDefend >nul 2>&1
sc config Sense start= disabled >nul 2>&1
sc stop Sense >nul 2>&1
sc config WdNisSvc start= disabled >nul 2>&1
sc stop WdNisSvc >nul 2>&1

rem 2. Nonaktifkan Windows Update & Background Update Orchestrator
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate\\AU" /v NoAutoUpdate /t REG_DWORD /d 1 /f
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate\\AU" /v AUOptions /t REG_DWORD /d 1 /f
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate" /v DisableWindowsUpdateAccess /t REG_DWORD /d 1 /f
sc config wuauserv start= disabled >nul 2>&1
net stop wuauserv >nul 2>&1
sc config bits start= disabled >nul 2>&1
net stop bits >nul 2>&1
sc config dosvc start= disabled >nul 2>&1
net stop dosvc >nul 2>&1
sc config UsoSvc start= disabled >nul 2>&1
net stop UsoSvc >nul 2>&1
sc config WaaSMedicSvc start= disabled >nul 2>&1
net stop WaaSMedicSvc >nul 2>&1

rem 3. Nonaktifkan Telemetry & Diagnostik Microsoft
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\DataCollection" /v AllowTelemetry /t REG_DWORD /d 0 /f
reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\DataCollection" /v AllowTelemetry /t REG_DWORD /d 0 /f
sc config DiagTrack start= disabled >nul 2>&1
net stop DiagTrack >nul 2>&1
sc config dmwappushservice start= disabled >nul 2>&1
net stop dmwappushservice >nul 2>&1
sc config WerSvc start= disabled >nul 2>&1
net stop WerSvc >nul 2>&1

rem 4. Nonaktifkan SysMain (Superfetch) untuk hemat RAM di VPS
sc config SysMain start= disabled >nul 2>&1
net stop SysMain >nul 2>&1

rem 5. Nonaktifkan Windows Search Indexer (mencegah disk IO 100%% & CPU spike)
sc config WSearch start= disabled >nul 2>&1
net stop WSearch >nul 2>&1

rem 6. Nonaktifkan popup Server Manager saat login
reg add "HKLM\\SOFTWARE\\Microsoft\\ServerManager" /v DoNotOpenServerManagerAtLogon /t REG_DWORD /d 1 /f
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\Server\\ServerManager" /v DoNotOpenServerManagerAtLogon /t REG_DWORD /d 1 /f

rem 7. Nonaktifkan Consumer Bloatware, Bing Search & Cortana
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\CloudContent" /v DisableWindowsConsumerFeatures /t REG_DWORD /d 1 /f
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\CloudContent" /v DisableSoftLanding /t REG_DWORD /d 1 /f
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\Windows Search" /v AllowCortana /t REG_DWORD /d 0 /f
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\Windows Search" /v DisableWebSearch /t REG_DWORD /d 1 /f
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\Windows Search" /v ConnectedSearchUseWeb /t REG_DWORD /d 0 /f

rem 8. Nonaktifkan Xbox & Gaming Services
sc config XblAuthManager start= disabled >nul 2>&1
sc config XblGameSave start= disabled >nul 2>&1
sc config XboxNetApiSvc start= disabled >nul 2>&1
sc config XboxGipSvc start= disabled >nul 2>&1

if exist "%SystemDrive%\\windows-set-wallpaper.bat" call "%SystemDrive%\\windows-set-wallpaper.bat" >> "%BOT_TELE_LOG%" 2>&1
if exist "%SystemRoot%\\bot-tele-chrome-required" if not exist "%SystemRoot%\\bot-tele-chrome-ready" (
    if exist "%SystemDrive%\\windows-install-chrome.bat" (
        echo [%date% %time%] WARNING: Chrome install deferred; scheduling background retry tasks>>"%BOT_TELE_LOG%"
        schtasks /Create /TN "DankaChromeBootstrap" /SC ONSTART /RU SYSTEM /RL HIGHEST /TR "cmd.exe /c %SystemDrive%\\windows-install-chrome.bat" /F >>"%BOT_TELE_LOG%" 2>&1
        schtasks /Create /TN "DankaChromeRetry" /SC MINUTE /MO 1 /RU SYSTEM /RL HIGHEST /TR "cmd.exe /c %SystemDrive%\\windows-install-chrome.bat" /F >>"%BOT_TELE_LOG%" 2>&1
    )
)
rem Remove staged OOBE answer files and temporary netconf scripts after first boot.
del /f /q "%SystemRoot%\\Panther\\Unattend.xml" >nul 2>&1
del /f /q "%SystemRoot%\\Panther\\Unattend\\Unattend.xml" >nul 2>&1
del /f /q "%SystemRoot%\\System32\\Sysprep\\unattend.xml" >nul 2>&1
del /f /q "%SystemRoot%\\System32\\Sysprep\\Panther\\unattend.xml" >nul 2>&1
reg delete "HKLM\\SYSTEM\\Setup" /v UnattendFile /f >nul 2>&1
del /f /q "%SystemDrive%\\windows-set-netconf-*.bat" >nul 2>&1
echo ready>"%SystemRoot%\\bot-tele-rdp-ready"
echo [%date% %time%] bot-tele RDP ready>>"%BOT_TELE_LOG%"
schtasks /Delete /TN "DankaRdpBootstrap" /F >nul 2>&1
del "%~f0"
EOF_RDP_FIX
    unix2dos "$os_dir/windows-fix-rdp.bat" 2>/dev/null || true
'''
rdp_task_bat_code = r'''    cat << 'EOF_RDP_TASK' > "$os_dir/windows-rdp-register-task.bat"
@echo off
set "DANKA_LOG=%SystemDrive%\\windows-setup.log"
echo [%date% %time%] Registering SYSTEM RDP startup task.>>"%DANKA_LOG%"
schtasks /Query /TN "DankaRdpBootstrap" >nul 2>&1
if errorlevel 1 (
    schtasks /Create /TN "DankaRdpBootstrap" /SC ONSTART /RU SYSTEM /RL HIGHEST /TR "cmd.exe /c %SystemDrive%\\windows-fix-rdp.bat" /F >>"%DANKA_LOG%" 2>&1
    if errorlevel 1 (
        echo [%date% %time%] ERROR: Could not register DankaRdpBootstrap.>>"%DANKA_LOG%"
        call "%SystemDrive%\\windows-fix-rdp.bat"
        exit /b %ERRORLEVEL%
    )
)
schtasks /Run /TN "DankaRdpBootstrap" >>"%DANKA_LOG%" 2>&1
if errorlevel 1 (
    echo [%date% %time%] ERROR: Could not start DankaRdpBootstrap.>>"%DANKA_LOG%"
    call "%SystemDrive%\\windows-fix-rdp.bat"
)
exit /b 0
EOF_RDP_TASK
    unix2dos "$os_dir/windows-rdp-register-task.bat" 2>/dev/null || true
'''
setup_complete_bootstrap_code = r'''    setup_complete=$(get_path_in_correct_case "$os_dir/Windows/Setup/Scripts/SetupComplete.cmd")
    mkdir -p "$(dirname "$setup_complete")"
    setup_complete_mod=$(mktemp)
    cat >"$setup_complete_mod" <<'EOF_DANKA_SETUP_TASK'
@echo off
if exist "%SystemDrive%\\windows-rdp-register-task.bat" call "%SystemDrive%\\windows-rdp-register-task.bat"
EOF_DANKA_SETUP_TASK
    if [ -f "$setup_complete" ]; then
        cat "$setup_complete" >>"$setup_complete_mod"
    fi
    unix2dos "$setup_complete_mod" 2>/dev/null || true
    cat "$setup_complete_mod" >"$setup_complete"
    rm -f "$setup_complete_mod"
    echo "[PATCH] SetupComplete RDP task trigger registered" >&2
'''

# A Hyper-V-built DD image can contain VirtIO packages in DriverStore without
# having the boot-critical storage service enabled. The target KVM then falls
# into WinRE before any Windows startup batch can run. Patch only the storage
# driver required by the current target when it can be detected. DriverStore
# lookup is deliberately bounded to the matching INF package directory so the
# offline NTFS scan cannot stall for minutes.
virtio_boot_fix_code = r'''    _system_hive=$(get_path_in_correct_case "$os_dir/Windows/System32/config/SYSTEM")
    if [ -f "$_system_hive" ]; then
        _virtio_store=$(get_path_in_correct_case "$os_dir/Windows/System32/DriverStore/FileRepository")
        _virtio_drivers=$(get_path_in_correct_case "$os_dir/Windows/System32/drivers")
        _storage_driver=$(get_drivers "/sys/block/$xda" 2>/dev/null | grep -E '^(virtio_blk|virtio_scsi)$' | head -n1 || true)
        case "$_storage_driver" in
            virtio_blk) _required_virtio=viostor ;;
            virtio_scsi) _required_virtio=vioscsi ;;
            *) _required_virtio= ;;
        esac
        if [ -n "$_required_virtio" ]; then
            _virtio_services="$_required_virtio"
            _storage_label="$_storage_driver"
        else
            _virtio_services="viostor vioscsi"
            _storage_label="unknown"
        fi
        echo "[PATCH] VirtIO storage preparation: target=$_storage_label, service(s)=$_virtio_services"

        _virtio_reg=/tmp/bot-tele-virtio-storage.reg
        : > "$_virtio_reg"
        _virtio_patched=
        apk add hivex-perl >/dev/null

        # Avoid reading SYSTEM\\Select with hivexget here. Some full Server
        # images can make that offline read block for minutes on ntfs-3g.
        # Upstream reinstall also targets ControlSet001 for offline driver
        # injection; Windows normally boots that set for this captured image.
        _cs="ControlSet001"
        echo "[PATCH] VirtIO registry control set: $_cs"

        _oobe_in_progress=$(timeout 15s hivexget "$_system_hive" '\\Setup' OOBEInProgress 2>/dev/null | tr -d '\\r\\n' || true)
        _setup_in_progress=$(timeout 15s hivexget "$_system_hive" '\\Setup' SystemSetupInProgress 2>/dev/null | tr -d '\\r\\n' || true)
        _oobe_needs_unattend=0
        if [ "\${image_state:-}" != "IMAGE_STATE_COMPLETE" ] || [ "$_oobe_in_progress" = "1" ] || [ "$_setup_in_progress" = "1" ]; then
            _oobe_needs_unattend=1
        fi

        if [ "$_oobe_needs_unattend" = "1" ]; then
            _raw_arch=$(timeout 15s hivexget "$_system_hive" '\\'"$_cs"'\\Control\\Session Manager\\Environment' PROCESSOR_ARCHITECTURE 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -d '\\r\\n' || true)
            case "$_raw_arch" in
                amd64|x86_64) _bot_arch=amd64 ;;
                x86|i386) _bot_arch=x86 ;;
                arm64|aarch64) _bot_arch=arm64 ;;
                *) _bot_arch=amd64 ;;
            esac
            _ui_langs=$(timeout 15s hivexregedit --export "$_system_hive" '\\'"$_cs"'\\Control\\MUI\\UILanguages' 2>/dev/null | sed -n 's/^\\[\\\\[^\\\\]*\\\\Control\\\\MUI\\\\UILanguages\\\\\\([^\\\\]*\\)\\]$/\\1/p' || true)
            if printf '%s\\n' "$_ui_langs" | grep -Fixq 'en-US'; then
                _bot_ui_lang=en-US
            else
                _bot_ui_lang=$(printf '%s\\n' "$_ui_langs" | grep -E '^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})+$' | head -n 1 || true)
                [ -n "$_bot_ui_lang" ] || _bot_ui_lang=en-US
            fi
            echo "[PATCH] OOBE unattend required (ImageState=\${image_state:-unknown}, OOBEInProgress=\${_oobe_in_progress:-unset}, arch=$_bot_arch, ui_lang=$_bot_ui_lang)"

            _oobe_tmp=/tmp/bot-tele-oobe-unattend.xml
            cat << 'EOF_BOT_TELE_UNATTEND' > "$_oobe_tmp"
<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend">
  <settings pass="specialize">
    <component name="Microsoft-Windows-International-Core" processorArchitecture="__BOT_ARCH__" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
      <InputLocale>0409:00000409</InputLocale>
      <SystemLocale>__BOT_UI_LANG__</SystemLocale>
      <UILanguage>__BOT_UI_LANG__</UILanguage>
      <UILanguageFallback>en-US</UILanguageFallback>
      <UserLocale>__BOT_UI_LANG__</UserLocale>
    </component>
    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="__BOT_ARCH__" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
      <ComputerName>*</ComputerName>
      <TimeZone>UTC</TimeZone>
    </component>
    <component name="Microsoft-Windows-TerminalServices-LocalSessionManager" processorArchitecture="__BOT_ARCH__" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
      <fDenyTSConnections>false</fDenyTSConnections>
    </component>
    <component name="Microsoft-Windows-Deployment" processorArchitecture="__BOT_ARCH__" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
      <RunSynchronous>
        <RunSynchronousCommand wcm:action="add">
          <Order>1</Order>
          <Path>cmd /c "for %a in (Administrator Administrador Administrateur Administratör Администратор Järjestelmänvalvoja Rendszergazda) do (net user %a /active:yes &amp;&amp; exit 0) &amp; exit 0"</Path>
        </RunSynchronousCommand>
        <RunSynchronousCommand wcm:action="add">
          <Order>2</Order>
          <Path>cmd /c "reg add HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\OOBE /v BypassNRO /t REG_DWORD /d 1 /f &amp; exit 0"</Path>
        </RunSynchronousCommand>
      </RunSynchronous>
    </component>
  </settings>
  <settings pass="oobeSystem">
    <component name="Microsoft-Windows-International-Core" processorArchitecture="__BOT_ARCH__" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
      <InputLocale>0409:00000409</InputLocale>
      <SystemLocale>__BOT_UI_LANG__</SystemLocale>
      <UILanguage>__BOT_UI_LANG__</UILanguage>
      <UILanguageFallback>en-US</UILanguageFallback>
      <UserLocale>__BOT_UI_LANG__</UserLocale>
    </component>
    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="__BOT_ARCH__" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
      <OOBE>
        <HideEULAPage>true</HideEULAPage>
        <HideLocalAccountScreen>true</HideLocalAccountScreen>
        <HideOEMRegistrationScreen>true</HideOEMRegistrationScreen>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>
        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
        <ProtectYourPC>3</ProtectYourPC>
        <SkipMachineOOBE>true</SkipMachineOOBE>
        <SkipUserOOBE>true</SkipUserOOBE>
      </OOBE>
      <UserAccounts>
        <AdministratorPassword>
          <Value>${adminPasswordBase64}</Value>
          <PlainText>false</PlainText>
        </AdministratorPassword>
      </UserAccounts>
      <TimeZone>UTC</TimeZone>
    </component>
  </settings>
</unattend>
EOF_BOT_TELE_UNATTEND
            sed -i -e "s|__BOT_ARCH__|$_bot_arch|g" -e "s|__BOT_UI_LANG__|$_bot_ui_lang|g" "$_oobe_tmp"
            unix2dos "$_oobe_tmp" 2>/dev/null || true

            _oobe_panther=$(get_path_in_correct_case "$os_dir/Windows/Panther")
            _oobe_sysprep=$(get_path_in_correct_case "$os_dir/Windows/System32/Sysprep")
            mkdir -p "$_oobe_panther" "$_oobe_panther/Unattend" "$_oobe_sysprep" "$_oobe_sysprep/Panther"
            _oobe_panther_xml=$(get_path_in_correct_case "$_oobe_panther/Unattend.xml")
            if [ -f "$_oobe_panther_xml" ]; then
                cp -p "$_oobe_panther_xml" "$_oobe_panther_xml.bot-tele-backup" 2>/dev/null || true
            fi
            cp -f "$_oobe_tmp" "$_oobe_panther_xml"
            cp -f "$_oobe_tmp" "$(get_path_in_correct_case "$_oobe_panther/Unattend/Unattend.xml")"
            cp -f "$_oobe_tmp" "$(get_path_in_correct_case "$_oobe_sysprep/unattend.xml")"
            cp -f "$_oobe_tmp" "$(get_path_in_correct_case "$_oobe_sysprep/Panther/unattend.xml")"
            rm -f "$_oobe_tmp"

            cat >> "$_virtio_reg" <<'EOF_OOBE_UNATTEND_REG'
[\\Setup]
"UnattendFile"="C:\\\\Windows\\\\Panther\\\\Unattend.xml"

EOF_OOBE_UNATTEND_REG
            cat >> "$_virtio_reg" <<EOF_RDP_OOBE_BASELINE
[\\\\$_cs\\\\Services\\\\TermService]
"Start"=dword:00000002

[\\\\$_cs\\\\Control\\\\Terminal Server]
"fDenyTSConnections"=dword:00000000

[\\\\$_cs\\\\Control\\\\Terminal Server\\\\WinStations\\\\RDP-Tcp]
"UserAuthentication"=dword:00000000
"SecurityLayer"=dword:00000000
"MinEncryptionLevel"=dword:00000003
"fDisableClip"=dword:00000000
"fDisableCdm"=dword:00000000

EOF_RDP_OOBE_BASELINE
            echo "[PATCH] OOBE Unattend.xml written and SYSTEM\\\\Setup\\\\UnattendFile registered"
        else
            cat >> "$_virtio_reg" <<EOF_RDP_GATE
[\\\\$_cs\\\\Control\\\\Terminal Server]
"fDenyTSConnections"=dword:00000001

EOF_RDP_GATE
        fi

        for _svc in $_virtio_services; do
            echo "[PATCH] VirtIO locating $_svc.sys"
            _drv=$(get_path_in_correct_case "$_virtio_drivers/$_svc.sys")
            if [ ! -f "$_drv" ] && [ -d "$_virtio_store" ]; then
                _pkg=$(find "$_virtio_store" -maxdepth 1 -type d -iname "$_svc.inf_*" -print -quit 2>/dev/null || true)
                if [ -n "$_pkg" ]; then
                    _staged=$(find "$_pkg" -maxdepth 2 -type f -iname "$_svc.sys" -print -quit 2>/dev/null || true)
                    if [ -n "$_staged" ] && [ -f "$_staged" ]; then
                        cp -f "$_staged" "$_virtio_drivers/$_svc.sys"
                        _drv="$_virtio_drivers/$_svc.sys"
                    fi
                fi
            fi

            if [ ! -f "$_drv" ]; then
                if [ "$_required_virtio" = "$_svc" ]; then
                    apk del hivex-perl >/dev/null 2>&1 || true
                    error_and_exit "Custom Windows image is missing boot-critical $_svc.sys for target storage driver $_storage_driver."
                fi
                echo "[PATCH] VirtIO optional driver $_svc not present; skipping"
                continue
            fi

            if [ "$_svc" = viostor ]; then
                _bus=00000001
                _image_hex='53,00,79,00,73,00,74,00,65,00,6d,00,33,00,32,00,5c,00,64,00,72,00,69,00,76,00,65,00,72,00,73,00,5c,00,76,00,69,00,6f,00,73,00,74,00,6f,00,72,00,2e,00,73,00,79,00,73,00,00,00'
            else
                _bus=0000000a
                _image_hex='53,00,79,00,73,00,74,00,65,00,6d,00,33,00,32,00,5c,00,64,00,72,00,69,00,76,00,65,00,72,00,73,00,5c,00,76,00,69,00,6f,00,73,00,63,00,73,00,69,00,2e,00,73,00,79,00,73,00,00,00'
            fi

            # The VirtIO package is already staged in the captured Windows image.
            # Make the storage service boot-critical, then add the modern Windows
            # DriverDatabase association for the target VirtIO PCI IDs.
            cat >> "$_virtio_reg" <<EOF_VIRTIO_SERVICE
[\\\\$_cs\\\\Services\\\\$_svc]
"Type"=dword:00000001
"Start"=dword:00000000
"ErrorControl"=dword:00000001
"Group"="SCSI miniport"
"ImagePath"=hex(2):$_image_hex

[\\\\$_cs\\\\Services\\\\$_svc\\\\Parameters]
"BusType"=dword:$_bus
"DmaRemappingCompatible"=dword:00000000

[\\\\$_cs\\\\Services\\\\$_svc\\\\Parameters\\\\PnpInterface]
"5"=dword:00000001

[\\\\$_cs\\\\Services\\\\$_svc\\\\StartOverride]
"0"=dword:00000000

EOF_VIRTIO_SERVICE

            # Windows 8+/Server 2012+ uses SYSTEM\\DriverDatabase instead of
            # CriticalDeviceDatabase for boot-critical PnP association. Mirror
            # the virt-v2v/libguestfs approach so Windows can bind the target
            # VirtIO controller before the system volume is mounted.
            _drv_inf="guestor.inf"
            _drv_label="guestor.inf_tmp"
            _drv_conf="guestor_conf"
            if [ "$_svc" = viostor ]; then
                _pci_ids='VEN_1AF4&DEV_1001&SUBSYS_00021AF4&REV_00 VEN_1AF4&DEV_1042&SUBSYS_11001AF4&REV_01'
            else
                _pci_ids='VEN_1AF4&DEV_1004&SUBSYS_00081AF4&REV_00 VEN_1AF4&DEV_1048&SUBSYS_11001AF4&REV_01'
            fi

            cat >> "$_virtio_reg" <<EOF_VIRTIO_DDB_BASE
[\\\\DriverDatabase\\\\DriverInfFiles\\\\$_drv_inf]
@=hex(7):67,00,75,00,65,00,73,00,74,00,6f,00,72,00,2e,00,69,00,6e,00,66,00,5f,00,74,00,6d,00,70,00,00,00,00,00
"Active"="$_drv_label"
"Configurations"=hex(7):67,00,75,00,65,00,73,00,74,00,6f,00,72,00,5f,00,63,00,6f,00,6e,00,66,00,00,00,00,00

[\\\\DriverDatabase\\\\DriverPackages\\\\$_drv_label]
"Version"=hex:00,ff,09,00,00,00,00,00,7b,e9,36,4d,25,e3,ce,11,bf,c1,08,00,2b,e1,03,18,00,00,00,00,00,00,00,00,00,00,00,00,00,00,00,00,00,00,00,00,00,00,00,00

[\\\\DriverDatabase\\\\DriverPackages\\\\$_drv_label\\\\Configurations]

[\\\\DriverDatabase\\\\DriverPackages\\\\$_drv_label\\\\Configurations\\\\$_drv_conf]
"ConfigFlags"=dword:00000000
"Service"="$_svc"

[\\\\DriverDatabase\\\\DriverPackages\\\\$_drv_label\\\\Descriptors]

[\\\\DriverDatabase\\\\DriverPackages\\\\$_drv_label\\\\Descriptors\\\\PCI]

EOF_VIRTIO_DDB_BASE

            for _pci in $_pci_ids; do
                cat >> "$_virtio_reg" <<EOF_VIRTIO_DDB_DEVICE
[\\\\DriverDatabase\\\\DeviceIds\\\\PCI\\\\$_pci]
"$_drv_inf"=hex:01,ff,00,00

[\\\\DriverDatabase\\\\DriverPackages\\\\$_drv_label\\\\Descriptors\\\\PCI\\\\$_pci]
"Configuration"="$_drv_conf"

EOF_VIRTIO_DDB_DEVICE
            done
            _virtio_patched="$_virtio_patched $_svc"
        done

        if [ -s "$_virtio_reg" ]; then
            echo "[PATCH] VirtIO merging offline SYSTEM hive"
            if ! timeout 60s hivexregedit --merge "$_system_hive" "$_virtio_reg"; then
                apk del hivex-perl >/dev/null 2>&1 || true
                error_and_exit "Timed out or failed while enabling VirtIO storage driver in offline Windows registry."
            fi
            echo "[PATCH] VirtIO registry merge complete"
        fi
        apk del hivex-perl >/dev/null 2>&1 || true

        _bootstat=$(get_path_in_correct_case "$os_dir/Windows/bootstat.dat")
        if [ -f "$_bootstat" ]; then
            rm -f "$_bootstat"
        fi
        echo "[PATCH] VirtIO storage boot drivers prepared:$_virtio_patched target:$_storage_driver"
    fi'''

# Keep cosmetic setup after the upstream network scripts. A failed optional
# customization must not abort SetupComplete before the VPS has networking.
wallpaper_bat_code = r'''    cat << 'EOF_WALLPAPER_PS1' > "$os_dir/danka-wallpaper.ps1"
$ErrorActionPreference = 'Stop'
if ($env:USERNAME -match '^(defaultuser0|SYSTEM)$') { exit 0 }
$marker = Join-Path $env:LOCALAPPDATA 'bot-tele-wallpaper-applied'
if (Test-Path -LiteralPath $marker) { exit 0 }
$wallpaper = $null
foreach ($candidate in @(
    (Join-Path $env:SystemRoot 'Web\\Wallpaper\\Danka\\wallpaper.jpg'),
    (Join-Path $env:SystemRoot 'Web\\Wallpaper\\Danka\\wallpaper.png'),
    (Join-Path $env:SystemRoot 'Web\\Wallpaper\\Danka\\wallpaper.bmp'),
    (Join-Path $env:SystemRoot 'bot-tele-wallpaper.jpg'),
    (Join-Path $env:SystemRoot 'bot-tele-wallpaper.png'),
    (Join-Path $env:SystemRoot 'bot-tele-wallpaper.bmp')
)) {
    if (Test-Path -LiteralPath $candidate) { $wallpaper = $candidate; break }
}
if (-not $wallpaper) { exit 0 }
$targetWallpaper = $wallpaper
try {
    Add-Type -AssemblyName System.Drawing
    $bmpDir = Join-Path $env:LOCALAPPDATA 'DankaWallpaper'
    New-Item -ItemType Directory -Force -Path $bmpDir | Out-Null
    $bmpPath = Join-Path $bmpDir 'wallpaper.bmp'
    $img = [System.Drawing.Image]::FromFile($wallpaper)
    try {
        $img.Save($bmpPath, [System.Drawing.Imaging.ImageFormat]::Bmp)
        if (Test-Path -LiteralPath $bmpPath) { $targetWallpaper = $bmpPath }
    } finally {
        $img.Dispose()
    }
} catch {}
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public class DankaWallpaper {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern bool SystemParametersInfo(int action, int param, string value, int flags);
}
'@
function Apply-DankaWallpaper {
    $themesDir = Join-Path $env:APPDATA 'Microsoft\\Windows\\Themes'
    Remove-Item -LiteralPath (Join-Path $themesDir 'TranscodedWallpaper') -Force -ErrorAction SilentlyContinue
    Remove-Item -Path (Join-Path $themesDir 'CachedFiles\\*') -Force -ErrorAction SilentlyContinue
    Set-ItemProperty -LiteralPath 'HKCU:\\Control Panel\\Desktop' -Name Wallpaper -Value $targetWallpaper
    Set-ItemProperty -LiteralPath 'HKCU:\\Control Panel\\Desktop' -Name WallpaperStyle -Value '10'
    Set-ItemProperty -LiteralPath 'HKCU:\\Control Panel\\Desktop' -Name TileWallpaper -Value '0'
    [DankaWallpaper]::SystemParametersInfo(0x0014, 0, $targetWallpaper, 3) | Out-Null
}
Start-Sleep -Seconds 3
Apply-DankaWallpaper
Start-Sleep -Seconds 5
Apply-DankaWallpaper
Set-Content -LiteralPath $marker -Value 'applied' -Encoding Ascii -ErrorAction SilentlyContinue
try {
    Remove-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run' -Name SetDankaWallpaper -ErrorAction SilentlyContinue
} catch {}
EOF_WALLPAPER_PS1
    cat << 'EOF_WALLPAPER_INSTALL' > "$os_dir/windows-set-wallpaper.bat"
@echo off
setlocal EnableExtensions
set "WP="
set "WP_EXT="
for %%E in (jpg png bmp) do if exist "%SystemRoot%\\bot-tele-wallpaper.%%E" (
    set "WP=%SystemRoot%\\bot-tele-wallpaper.%%E"
    set "WP_EXT=%%E"
)
if not defined WP exit /b 0

mkdir "%SystemRoot%\\Web\\Wallpaper\\Danka" >nul 2>&1
set "WP_FINAL=%SystemRoot%\\Web\\Wallpaper\\Danka\\wallpaper.%WP_EXT%"
copy /y "%WP%" "%WP_FINAL%" >nul 2>&1
if not exist "%WP_FINAL%" set "WP_FINAL=%WP%"

takeown /f "%SystemRoot%\\Web\\Wallpaper\\Windows\\img0.jpg" /a >nul 2>&1
icacls "%SystemRoot%\\Web\\Wallpaper\\Windows\\img0.jpg" /grant Administrators:F >nul 2>&1
copy /y "%WP_FINAL%" "%SystemRoot%\\Web\\Wallpaper\\Windows\\img0.jpg" >nul 2>&1
del /f /q "%SystemRoot%\\Web\\4K\\Wallpaper\\Windows\\*.*" >nul 2>&1

reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\PersonalizationCSP" /v DesktopImagePath /t REG_SZ /d "%WP_FINAL%" /f >nul 2>&1
reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\PersonalizationCSP" /v DesktopImageUrl /t REG_SZ /d "%WP_FINAL%" /f >nul 2>&1
reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\PersonalizationCSP" /v DesktopImageStatus /t REG_DWORD /d 1 /f >nul 2>&1
reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\PersonalizationCSP" /v LockScreenImagePath /t REG_SZ /d "%WP_FINAL%" /f >nul 2>&1
reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\PersonalizationCSP" /v LockScreenImageUrl /t REG_SZ /d "%WP_FINAL%" /f >nul 2>&1
reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\PersonalizationCSP" /v LockScreenImageStatus /t REG_DWORD /d 1 /f >nul 2>&1
reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services" /v fDisableWallpaper /t REG_DWORD /d 0 /f >nul 2>&1

reg load HKU\\DefaultUser "%SystemDrive%\\Users\\Default\\NTUSER.DAT" >nul 2>&1
if not errorlevel 1 (
    reg add "HKU\\DefaultUser\\Control Panel\\Desktop" /v Wallpaper /t REG_SZ /d "%WP_FINAL%" /f >nul 2>&1
    reg add "HKU\\DefaultUser\\Control Panel\\Desktop" /v WallpaperStyle /t REG_SZ /d "10" /f >nul 2>&1
    reg add "HKU\\DefaultUser\\Control Panel\\Desktop" /v TileWallpaper /t REG_SZ /d "0" /f >nul 2>&1
    reg delete "HKU\\DefaultUser\\Control Panel\\Desktop" /v TranscodedImageCount /f >nul 2>&1
    reg unload HKU\\DefaultUser >nul 2>&1
)

for /d %%U in ("%SystemDrive%\\Users\\*") do (
    if exist "%%~fU\\NTUSER.DAT" (
        reg load HKU\\BotTeleUser "%%~fU\\NTUSER.DAT" >nul 2>&1
        if not errorlevel 1 (
            reg add "HKU\\BotTeleUser\\Control Panel\\Desktop" /v Wallpaper /t REG_SZ /d "%WP_FINAL%" /f >nul 2>&1
            reg add "HKU\\BotTeleUser\\Control Panel\\Desktop" /v WallpaperStyle /t REG_SZ /d "10" /f >nul 2>&1
            reg add "HKU\\BotTeleUser\\Control Panel\\Desktop" /v TileWallpaper /t REG_SZ /d "0" /f >nul 2>&1
            reg delete "HKU\\BotTeleUser\\Control Panel\\Desktop" /v TranscodedImageCount /f >nul 2>&1
            reg unload HKU\\BotTeleUser >nul 2>&1
        )
    )
    if exist "%%~fU\\AppData\\Roaming\\Microsoft\\Windows\\Themes\\TranscodedWallpaper" del /f /q "%%~fU\\AppData\\Roaming\\Microsoft\\Windows\\Themes\\TranscodedWallpaper" >nul 2>&1
    if exist "%%~fU\\AppData\\Roaming\\Microsoft\\Windows\\Themes\\CachedFiles" del /f /q "%%~fU\\AppData\\Roaming\\Microsoft\\Windows\\Themes\\CachedFiles\\*.*" >nul 2>&1
)

reg add "HKU\\.DEFAULT\\Control Panel\\Desktop" /v Wallpaper /t REG_SZ /d "%WP_FINAL%" /f >nul 2>&1
reg add "HKU\\.DEFAULT\\Control Panel\\Desktop" /v WallpaperStyle /t REG_SZ /d "10" /f >nul 2>&1
reg add "HKU\\.DEFAULT\\Control Panel\\Desktop" /v TileWallpaper /t REG_SZ /d "0" /f >nul 2>&1
reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run" /v SetDankaWallpaper /t REG_SZ /d "powershell.exe -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File %SystemDrive%\\danka-wallpaper.ps1" /f >nul 2>&1
del "%~f0" >nul 2>&1
exit /b 0
EOF_WALLPAPER_INSTALL
    unix2dos "$os_dir/danka-wallpaper.ps1" 2>/dev/null || true
    unix2dos "$os_dir/windows-set-wallpaper.bat" 2>/dev/null || true
    bats="$bats windows-set-wallpaper.bat"'''

${chromeBatPatch}

for line in lines:
    if line.strip() == 'download $confhome/windows-del-gpo.bat $os_dir/windows-del-gpo.bat':
        new_lines.append(line)
        new_lines.append(r'''        _gpo_guard=$(mktemp)
        printf '%s\\n' '@if not exist "%SystemRoot%\\bot-tele-rdp-ready" exit /b 1' > "$_gpo_guard"
        cat "$os_dir/windows-del-gpo.bat" >> "$_gpo_guard"
        unix2dos "$_gpo_guard" 2>/dev/null || true
        cat "$_gpo_guard" > "$os_dir/windows-del-gpo.bat"
        rm -f "$_gpo_guard"

        # scripts.ini alone is not reliable on captured Server images. Register
        # the LocalGPO startup script in the offline SOFTWARE hive as well, and
        # cap the pre-policy network wait so netconf inside the startup script
        # cannot deadlock behind Group Policy waiting for networking.
        _software_hive=$(get_path_in_correct_case "$os_dir/Windows/System32/config/SOFTWARE")
        if [ -f "$_software_hive" ]; then
            _gpo_reg=/tmp/bot-tele-gpo-startup.reg
            # hivexregedit creates one key at a time, not its missing ancestors.
            # Declare parents first; empty sections preserve existing values.
            cat > "$_gpo_reg" <<'EOF_BOT_GPO_REG'
[\\Microsoft]

[\\Microsoft\\Windows]

[\\Microsoft\\Windows\\CurrentVersion]

[\\Microsoft\\Windows\\CurrentVersion\\Group Policy]

[\\Microsoft\\Windows\\CurrentVersion\\Group Policy\\Scripts]

[\\Microsoft\\Windows\\CurrentVersion\\Group Policy\\Scripts\\Startup]

[\\Microsoft\\Windows\\CurrentVersion\\Group Policy\\Scripts\\Startup\\0]
"GPO-ID"="LocalGPO"
"SOM-ID"="Local"
"FileSysPath"="C:\\\\Windows\\\\System32\\\\GroupPolicy\\\\Machine"
"DisplayName"="Local Group Policy"
"GPOName"="Local Group Policy"
"PSScriptOrder"=dword:00000001

[\\Microsoft\\Windows\\CurrentVersion\\Group Policy\\Scripts\\Startup\\0\\0]
"Script"="C:\\\\windows-rdp-register-task.bat"
"Parameters"=""
"IsPowershell"=dword:00000000
"ExecTime"=hex(b):00,00,00,00,00,00,00,00

[\\Microsoft\\Windows\\CurrentVersion\\Group Policy\\State]

[\\Microsoft\\Windows\\CurrentVersion\\Group Policy\\State\\Machine]

[\\Microsoft\\Windows\\CurrentVersion\\Group Policy\\State\\Machine\\Scripts]

[\\Microsoft\\Windows\\CurrentVersion\\Group Policy\\State\\Machine\\Scripts\\Startup]

[\\Microsoft\\Windows\\CurrentVersion\\Group Policy\\State\\Machine\\Scripts\\Startup\\0]
"GPO-ID"="LocalGPO"
"SOM-ID"="Local"
"FileSysPath"="C:\\\\Windows\\\\System32\\\\GroupPolicy\\\\Machine"
"DisplayName"="Local Group Policy"
"GPOName"="Local Group Policy"
"PSScriptOrder"=dword:00000001

[\\Microsoft\\Windows\\CurrentVersion\\Group Policy\\State\\Machine\\Scripts\\Startup\\0\\0]
"Script"="C:\\\\windows-rdp-register-task.bat"
"Parameters"=""
"IsPowershell"=dword:00000000
"ExecTime"=hex(b):00,00,00,00,00,00,00,00

[\\Policies]

[\\Policies\\Microsoft]

[\\Policies\\Microsoft\\Windows]

[\\Policies\\Microsoft\\Windows\\System]

[\\Policies\\Microsoft\\Windows\\System\\Scripts]

[\\Policies\\Microsoft\\Windows\\System\\Scripts\\Startup]

[\\Policies\\Microsoft\\Windows\\System\\Scripts\\Startup\\0]
"GPO-ID"="LocalGPO"
"SOM-ID"="Local"
"FileSysPath"="C:\\\\Windows\\\\System32\\\\GroupPolicy\\\\Machine"
"DisplayName"="Local Group Policy"
"GPOName"="Local Group Policy"

[\\Policies\\Microsoft\\Windows\\System\\Scripts\\Startup\\0\\0]
"Script"="C:\\\\windows-rdp-register-task.bat"
"Parameters"=""
"ExecTime"=hex(b):00,00,00,00,00,00,00,00

[\\Policies\\Microsoft\\Windows\\System]
"GpNetworkStartTimeoutPolicyValue"=dword:00000001
"SyncForegroundPolicy"=dword:00000000

[\\Microsoft\\Windows NT]

[\\Microsoft\\Windows NT\\CurrentVersion]

[\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon]
"GpNetworkStartTimeoutPolicyValue"=dword:00000001

[\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon]
"Shell"="explorer.exe"

[\\Policies\\Microsoft\\Windows NT]

[\\Policies\\Microsoft\\Windows NT\\Terminal Services]
"fEnableWddmDriver"=dword:00000000
"fDisableWallpaper"=dword:00000000
EOF_BOT_GPO_REG
            apk add hivex-perl >/dev/null
            echo "[PATCH] Registering LocalGPO startup bootstrap in offline SOFTWARE hive"
            if ! timeout 45s hivexregedit --merge "$_software_hive" "$_gpo_reg"; then
                apk del hivex-perl >/dev/null 2>&1 || true
                error_and_exit "Failed to register Windows startup bootstrap in offline SOFTWARE hive."
            fi
            apk del hivex-perl >/dev/null 2>&1 || true
            echo "[PATCH] LocalGPO startup bootstrap registry registration complete"
        fi''')
        new_lines.append(r'''        if $_bot_tele_setupcomplete_fallback; then
            echo "[PATCH] SetupComplete fallback retained; primary RDP task trigger is already installed" >&2
        fi''')
        continue
    if not gpo_found and line.strip() == 'if $use_gpo; then':
        gpo_found = True
        new_lines.append(r'''    # Generalized/OOBE images normally rely only on SetupComplete, which can
    # be delayed until interactive setup finishes. Keep that fallback, but also
    # register the same idempotent bootstrap through LocalGPO so network,
    # Administrator password and RDP can become ready on first machine startup.
    _bot_tele_setupcomplete_fallback=false
    if ! $use_gpo; then
        _bot_tele_setupcomplete_fallback=true
        use_gpo=true
        echo "[PATCH] OOBE/generalized Windows: enabling LocalGPO bootstrap with SetupComplete fallback" >&2
    fi''')
${hasWallpaperConfig ? "        new_lines.append(wallpaper_copy_code)\n        new_lines.append(wallpaper_bat_code)\n" : ""}
${input.installChrome === true ? "        new_lines.append(chrome_bat_code)\n" : ""}
        new_lines.append(r'''    bats="$bats windows-fix-rdp.bat"
    _bot_tele_after=
    for _bot_bat in $bats; do
        case "$_bot_bat" in
            windows-fix-rdp.bat) ;;
            windows-set-netconf-*.bat) ;;
            *) _bot_tele_after="$_bot_tele_after $_bot_bat" ;;
        esac
    done
    bats="windows-fix-rdp.bat$_bot_tele_after"
    echo "[PATCH] Windows startup order: $bats" >&2''')
    new_lines.append(line)
    if not bats_found and line.strip() == 'bats=':
        bats_found = True
        new_lines.append('    _bot_tele_windows_mount="$os_dir"')
        new_lines.append(virtio_boot_fix_code)
        new_lines.append(password_bat_code)
        new_lines.append(fix_bat_code)
        new_lines.append(rdp_task_bat_code)
        new_lines.append(setup_complete_bootstrap_code)

if not bats_found or not gpo_found:
    raise SystemExit('Windows setup hook not found; refusing incomplete installer patch')

patched_trans = '\\n'.join(new_lines) + '\\n'

# Image-type compatibility is patched in reinstall.sh before trans.sh is generated.
# Optimize the raw Windows image stream without buffering the compressed image in RAM.
# XZ/Zstandard can use at most two decoder threads when the archive contains
# independent blocks; single-block archives safely fall back to one active worker.
def replace_shell_function(source, function_name, replacement):
    lines = source.splitlines()
    marker = function_name + "() {"
    starts = [i for i, line in enumerate(lines) if line.strip() == marker]
    if len(starts) != 1:
        raise SystemExit(
            "Expected exactly one " + function_name + "() function; found "
            + str(len(starts)) + ". Refusing unsafe optimization."
        )
    start = starts[0]
    start_indent = len(lines[start]) - len(lines[start].lstrip())
    end = None
    for i in range(start + 1, len(lines)):
        line = lines[i]
        if line.strip() != "}":
            continue
        indent = len(line) - len(line.lstrip())
        if indent <= start_indent:
            end = i
            break
    if end is None:
        raise SystemExit("Could not find closing brace for " + function_name + "().")
    replacement_lines = replacement.splitlines()
    lines[start:end + 1] = replacement_lines
    return "\\n".join(lines) + "\\n"

optimized_pipe_extract = r"""pipe_extract() {
    _danka_threads=$(grep -c '^processor' /proc/cpuinfo 2>/dev/null || echo 1)
    case "$_danka_threads" in ''|*[!0-9]*) _danka_threads=1 ;; esac
    [ "$_danka_threads" -lt 1 ] && _danka_threads=1
    [ "$_danka_threads" -gt 2 ] && _danka_threads=2
    case "$img_type_warp" in
    xz)
        apk add xz
        xz -T"$_danka_threads" -dc
        ;;
    gzip)
        apk add gzip
        gzip -dc
        ;;
    zstd)
        apk add zstd
        zstd -T"$_danka_threads" -dc
        ;;
    tar)
        apk add tar
        tar x -O
        ;;
    tar.*)
        type=$(echo "$img_type_warp" | cut -d. -f2)
        apk add tar "$type"
        tar x "--$type" -O
        ;;
    '') cat ;;
    *) error_and_exit "Not supported img_type_warp: $img_type_warp" ;;
    esac
}"""
patched_trans = replace_shell_function(patched_trans, "pipe_extract", optimized_pipe_extract)

optimized_dd_raw = r"""dd_raw_with_extract() {
    info "dd raw"
    apk add wget python3

    _danka_dd_started=$(date +%s)
    echo "[DANKA_TIMING] image_stream_write_started=$_danka_dd_started"

    cat << 'EOF_STREAM_WRITER' > /tmp/bot-tele-stream-write.py
import os, struct, sys

dev_path = sys.argv[1]
inp = sys.stdin.buffer

def read_exact(n):
    buf = bytearray()
    while len(buf) < n:
        chunk = inp.read(n - len(buf))
        if not chunk:
            break
        buf.extend(chunk)
    return bytes(buf)

def skip_exact(n):
    rem = n
    while rem > 0:
        chunk = inp.read(min(rem, 4 * 1024 * 1024))
        if not chunk:
            return False
        rem -= len(chunk)
    return True

def drain():
    while inp.read(4 * 1024 * 1024):
        pass

def pwrite_all(fd, data, offset):
    mv = memoryview(data)
    written = 0
    while written < len(mv):
        n = os.pwrite(fd, mv[written:], offset + written)
        if n <= 0:
            raise OSError("short pwrite")
        written += n

first = read_exact(512)
if len(first) < 512:
    raise SystemExit("Image stream truncated (< 512 bytes)")

dev_fd = os.open(dev_path, os.O_WRONLY)
try:
    dev_size = os.lseek(dev_fd, 0, os.SEEK_END)
    os.lseek(dev_fd, 0, os.SEEK_SET)

    if first[:8] == b"conectix":
        disk_type = struct.unpack(">I", first[60:64])[0]
        if disk_type != 3:
            raise SystemExit(f"Unsupported VHD disk_type={disk_type}")
        dyn = read_exact(1024)
        if len(dyn) < 1024 or dyn[:8] != b"cxsparse":
            raise SystemExit("Invalid VHD dynamic header")
        table_off, _hdr_ver, max_entries, block_size = struct.unpack(">QIII", dyn[16:36])
        pos = 1536
        if table_off < pos:
            raise SystemExit(f"Unexpected VHD table_off={table_off}")
        if table_off > pos:
            if not skip_exact(table_off - pos):
                raise SystemExit("EOF before VHD BAT")
            pos = table_off
        bat_bytes = max_entries * 4
        bat_raw = read_exact(bat_bytes)
        if len(bat_raw) < bat_bytes:
            raise SystemExit("EOF reading VHD BAT")
        pos += bat_bytes
        entries = struct.unpack(f">{max_entries}I", bat_raw)
        bitmap_size = (((block_size // 512) + 7) // 8 + 511) // 512 * 512
        blocks = sorted((e * 512, idx) for idx, e in enumerate(entries) if e != 0xFFFFFFFF)
        zero_pad = b"\\x00" * min(4 * 1024 * 1024, dev_size)
        pwrite_all(dev_fd, zero_pad, 0)
        if dev_size > len(zero_pad):
            pwrite_all(dev_fd, zero_pad, dev_size - len(zero_pad))
        for file_off, vidx in blocks:
            if file_off < pos:
                raise SystemExit(f"VHD block out of order: {file_off} < {pos}")
            if file_off > pos:
                if not skip_exact(file_off - pos):
                    raise SystemExit("EOF skipping to VHD block")
                pos = file_off
            bm = read_exact(bitmap_size)
            if len(bm) < bitmap_size:
                raise SystemExit("EOF reading VHD bitmap")
            pos += bitmap_size
            data = read_exact(block_size)
            if len(data) < block_size:
                raise SystemExit("EOF reading VHD block data")
            pos += block_size
            dst_off = vidx * block_size
            if dst_off >= dev_size:
                continue
            write_len = min(block_size, dev_size - dst_off)
            pwrite_all(dev_fd, data[:write_len], dst_off)
        drain()
        print(f"[PATCH] Dynamic VHD streamed: {len(blocks)} blocks ({len(blocks)*block_size//1048576} MiB)", flush=True)

    elif first[:8] == b"vhdxfile":
        hdr_rest = read_exact(327680 - 512)
        hdr = first + hdr_rest
        pos = len(hdr)
        BAT_GUID = bytes.fromhex("6677c22d23f600429d64115e9bfd4a08")
        META_GUID = bytes.fromhex("06a27c8b90479a4bb8fe575f050f886e")
        bat_reg = None
        meta_reg = None
        for rt_off in (196608, 262144):
            if hdr[rt_off:rt_off+4] == b"regi":
                cnt = struct.unpack("<I", hdr[rt_off+8:rt_off+12])[0]
                for j in range(cnt):
                    e = rt_off + 16 + j * 32
                    guid = hdr[e:e+16]
                    fo, flen = struct.unpack("<QI", hdr[e+16:e+28])
                    if guid == BAT_GUID:
                        bat_reg = (fo, flen)
                    elif guid == META_GUID:
                        meta_reg = (fo, flen)
                if bat_reg and meta_reg:
                    break
        if not bat_reg or not meta_reg:
            raise SystemExit("VHDX BAT/Metadata region not found")
        regions = sorted([("meta", meta_reg[0], meta_reg[1]), ("bat", bat_reg[0], bat_reg[1])], key=lambda x: x[1])
        reg_data = {}
        for name, fo, flen in regions:
            if fo < pos:
                raise SystemExit(f"VHDX region {name} before pos")
            if fo > pos:
                if not skip_exact(fo - pos):
                    raise SystemExit(f"EOF before VHDX {name}")
                pos = fo
            buf = read_exact(flen)
            if len(buf) < flen:
                raise SystemExit(f"EOF reading VHDX {name}")
            pos += flen
            reg_data[name] = buf
        mb = reg_data["meta"]
        if mb[:8] != b"metadata":
            raise SystemExit("Invalid VHDX metadata signature")
        mcnt = struct.unpack("<H", mb[10:12])[0]
        FILE_PARAMS_GUID = bytes.fromhex("3767a1ca36fa434db3b633f0aa44e76b")
        VDISK_SIZE_GUID = bytes.fromhex("2442a52f1bcd7648b2115dbed83bf4b8")
        LOG_SEC_GUID = bytes.fromhex("1dbf41816fa90947ba47f233a8faab5f")
        block_size = None
        vdisk_size = None
        log_sec = 512
        for j in range(mcnt):
            e = 32 + j * 32
            guid = mb[e:e+16]
            ioff, ilen = struct.unpack("<II", mb[e+16:e+24])
            if guid == FILE_PARAMS_GUID:
                block_size = struct.unpack("<I", mb[ioff:ioff+4])[0]
            elif guid == VDISK_SIZE_GUID:
                vdisk_size = struct.unpack("<Q", mb[ioff:ioff+8])[0]
            elif guid == LOG_SEC_GUID:
                log_sec = struct.unpack("<I", mb[ioff:ioff+4])[0]
        if not block_size or not vdisk_size:
            raise SystemExit("VHDX missing block_size or vdisk_size")
        chunk_ratio = (1 << 23) * log_sec // block_size
        total_data_blocks = (vdisk_size + block_size - 1) // block_size
        bat_buf = reg_data["bat"]
        blocks = []
        bat_idx = 0
        for vidx in range(total_data_blocks):
            if vidx > 0 and (vidx % chunk_ratio == 0):
                bat_idx += 1
            if (bat_idx + 1) * 8 > len(bat_buf):
                break
            entry = struct.unpack("<Q", bat_buf[bat_idx*8:(bat_idx+1)*8])[0]
            bat_idx += 1
            state = entry & 0x7
            file_off_mb = (entry >> 20) & 0xFFFFFFFFFFF
            if state == 6 and file_off_mb > 0:
                blocks.append((file_off_mb * 1048576, vidx))
        blocks.sort()
        zero_pad = b"\\x00" * min(4 * 1024 * 1024, dev_size)
        pwrite_all(dev_fd, zero_pad, 0)
        if dev_size > len(zero_pad):
            pwrite_all(dev_fd, zero_pad, dev_size - len(zero_pad))
        for file_off, vidx in blocks:
            if file_off < pos:
                raise SystemExit(f"VHDX block out of order: {file_off} < {pos}")
            if file_off > pos:
                if not skip_exact(file_off - pos):
                    raise SystemExit("EOF skipping to VHDX block")
                pos = file_off
            dst_off = vidx * block_size
            rem = block_size
            cur_dst = dst_off
            while rem > 0:
                chunk = read_exact(min(rem, 4 * 1024 * 1024))
                if not chunk:
                    raise SystemExit("EOF reading VHDX block")
                pos += len(chunk)
                rem -= len(chunk)
                if cur_dst < dev_size:
                    wlen = min(len(chunk), dev_size - cur_dst)
                    pwrite_all(dev_fd, chunk[:wlen], cur_dst)
                cur_dst += len(chunk)
        drain()
        print(f"[PATCH] Dynamic VHDX streamed: {len(blocks)} blocks ({len(blocks)*block_size//1048576} MiB)", flush=True)

    else:
        pwrite_all(dev_fd, first, 0)
        off = len(first)
        while True:
            chunk = inp.read(4 * 1024 * 1024)
            if not chunk:
                break
            if off < dev_size:
                wlen = min(len(chunk), dev_size - off)
                pwrite_all(dev_fd, chunk[:wlen], off)
            off += len(chunk)
finally:
    os.fsync(dev_fd)
    os.close(dev_fd)
EOF_STREAM_WRITER

    blkdiscard /dev/$xda 2>/dev/null || true

    # Keep the image streaming into the target disk; do not buffer it in RAM.
    # Streams raw, dynamic VHD (conectix/cxsparse), and dynamic VHDX directly (4M chunks; fallback dd bs=4M).
    if ! (set -o pipefail; wget "$img" -O- | pipe_extract | python3 /tmp/bot-tele-stream-write.py /dev/$xda) 2>/tmp/dd_stderr; then
        if grep -iq 'No space' /tmp/dd_stderr; then
            apk add parted
            disk_size=$(get_disk_size /dev/$xda)
            disk_end=$((disk_size - 1))
            if last_part_end=$(parted -sf /dev/$xda 'unit b print' ---pretend-input-tty |
                del_empty_lines | tail -1 | awk '{print $3}' | sed 's/B//' | grep .); then
                echo "Last part end: $last_part_end"
                echo "Disk end:      $disk_end"
                if [ "$last_part_end" -le "$disk_end" ]; then
                    echo "Safely ignore no space error."
                else
                    error_and_exit "$(cat /tmp/dd_stderr)"
                fi
            else
                error_and_exit "$(cat /tmp/dd_stderr)"
            fi
        else
            error_and_exit "$(cat /tmp/dd_stderr)"
        fi
    fi

    rm -f /tmp/bot-tele-stream-write.py
    apk del python3 >/dev/null 2>&1 || true

    _danka_dd_finished=$(date +%s)
    _danka_dd_elapsed=$((_danka_dd_finished - _danka_dd_started))
    echo "[DANKA_TIMING] image_stream_write_finished=$_danka_dd_finished elapsed_seconds=$_danka_dd_elapsed"
}"""
patched_trans = replace_shell_function(patched_trans, "dd_raw_with_extract", optimized_dd_raw)

reboot_tail = '# swapoff -a\\n# umount ?\\nsync\\nreboot\\n'
if patched_trans.count(reboot_tail) != 1 or not patched_trans.rstrip().endswith(reboot_tail.rstrip()):
    raise SystemExit('Windows disk finalization hook not found; refusing incomplete installer patch')
windows_reboot_tail = r'''# Flush and close the Windows DD filesystem before reboot. A checksum while
# still mounted may only verify page-cache data rather than persisted bytes.
if [ "$distro" = dd ] && [ -n "\${_bot_tele_windows_mount:-}" ]; then
    _bot_tele_windows_device=$(findmnt -n -o SOURCE --mountpoint "$_bot_tele_windows_mount")
    # findmnt may append a filesystem root such as [/subpath] to SOURCE.
    _bot_tele_windows_device=\${_bot_tele_windows_device%%\\[*}
    case "$_bot_tele_windows_device" in
        /dev/*) ;;
        *) error_and_exit "Cannot locate mounted Windows DD partition before reboot." ;;
    esac
    sync
    if ! umount "$_bot_tele_windows_mount"; then
        error_and_exit "Cannot cleanly unmount Windows DD partition; refusing reboot."
    fi
    if ! mount -o ro "$_bot_tele_windows_device" "$_bot_tele_windows_mount"; then
        error_and_exit "Cannot reopen Windows DD partition for persisted verification."
    fi
    if [ -n "\${_bot_tele_chrome_expected:-}" ]; then
        _bot_tele_persisted_hash=$(sha256sum < "$_bot_tele_chrome_file") || error_and_exit "Cannot read persisted Chrome package."
        if [ "\${_bot_tele_persisted_hash%% *}" != "$_bot_tele_chrome_expected" ] ||
            [ "$(cat "$_bot_tele_chrome_manifest")" != "$_bot_tele_chrome_expected" ]; then
            error_and_exit "Persisted Chrome package failed checksum verification; refusing reboot."
        fi
    fi
    if ! umount "$_bot_tele_windows_mount"; then
        error_and_exit "Cannot close verified Windows DD partition; refusing reboot."
    fi
    echo "[PATCH] Windows DD partition cleanly unmounted and persisted assets verified"
fi
sync
${input.hostManagedBoot ? "poweroff" : "reboot"}
'''
patched_trans = patched_trans.replace(reboot_tail, windows_reboot_tail, 1)

with open(trans_path, 'w', encoding='utf-8') as f:
    f.write(patched_trans)
print('[PATCH] trans.sh patched: bats=' + str(bats_found) + ', gpo=' + str(gpo_found))
EOF_PATCH_PY

python3 -c '
with open("/root/reinstall.sh", "r", encoding="utf-8") as f:
    content = f.read()
target = "chmod a+x $initrd_dir/trans.sh $initrd_dir/initrd-network.sh"
replacement = target + "\\n    python3 /root/patch_trans.py \\\"$initrd_dir/trans.sh\\\""
if target not in content:
    raise SystemExit("Target hook string not found in reinstall.sh")
content = content.replace(target, replacement, 1)

ft_target = "type=\\"$(file -b $file | fix_file_type)\\""
ft_replacement = """_magic8=$(head -c 8 "$file" 2>/dev/null | tr -d "\\0" || true)
        if [ "$_magic8" = "conectix" ] || [ "$_magic8" = "vhdxfile" ]; then
            type="raw"
        else
            type="$(file -b $file | fix_file_type)"
        fi"""
if ft_target not in content:
    raise SystemExit("file_enhanced hook string not found in reinstall.sh")
content = content.replace(ft_target, ft_replacement, 1)

with open("/root/reinstall.sh", "w", encoding="utf-8") as f:
    f.write(content)
print("[PATCH] Hook patch_trans.py + VHD/VHDX file_enhanced aktif di reinstall.sh")
'

${input.hostManagedBoot ? diskIdentityScript(input.targetDisk!) : ""}bash /root/reinstall.sh dd \\
  ${input.targetDisk ? `--target-disk ${quote(input.targetDisk)} ` : ""}\\
  --img ${quote(imageUrl)} \\
  --username administrator \\
  --rdp-port 3389 \\
  --password ${quote(input.windowsPassword)} </dev/null
touch "$state/prepared"
trap - EXIT
echo __VPS_PREPARED__
`;
    const result = await (deps.ssh ?? executeSsh)({ ip: input.ip, password: input.password, username: input.username ?? "root", command: input.username && input.username !== "root" ? "sudo -n bash -s" : "bash -s", stdin: script, timeoutMs: 15 * 60_000, mutation: true }, signal);
    const sanitized = redactInstallerOutput(result.output, [input.password, input.windowsPassword, passwordBase64, adminPasswordBase64, imageUrl]);
    const logUrl = extractInstallerLogUrl(sanitized, input.ip);
    const state = result.code === 0 && sanitized.includes("__VPS_PREPARED__") ? "prepared"
        : result.code === 0 && sanitized.includes("__VPS_RUNNING__") ? "running" : "failed";
    if (state === "failed") {
        const lines = sanitized.trim().split("\n").filter(Boolean);
        const errorDetail = sanitized.includes("__VPS_IMAGE_UNREACHABLE__")
            ? "Image Windows tidak dapat dijangkau dari VPS."
            : sanitized.includes("__VPS_CHROME_PACKAGE_UNREACHABLE__")
                ? "Paket Google Chrome tidak dapat diunduh saat persiapan; disk Windows belum dijalankan."
                : sanitized.includes("__VPS_CHROME_PACKAGE_INVALID__")
                    ? "Paket Google Chrome yang diunduh tidak valid; disk Windows belum dijalankan."
                    : lines.slice(-5).join(" | ").slice(0, 300);
        console.error(`[VPS:${input.orderId}] launchWindows failed (code: ${result.code}):\n${sanitized}`);
        return { state, ...(logUrl ? { logUrl } : {}), errorDetail, bootMode: input.bootMode, imageUrl };
    }
    return { state, ...(logUrl ? { logUrl } : {}), bootMode: input.bootMode, imageUrl };
}

export async function scheduleInstallerReboot(input: { ip: string; password: string; username?: string; orderId: string }, signal?: AbortSignal, deps: InstallerDependencies = {}): Promise<"scheduled" | "already_scheduled" | "failed"> {
    const directory = stateDirectory(input.orderId);
    const script = `set -eu
state=${quote(directory)}
test -f "$state/prepared" || { echo __VPS_REBOOT_FAILED__; exit 1; }
if ! mkdir "$state/reboot-requested" 2>/dev/null; then
  if [ -f "$state/reboot-failed" ]; then echo __VPS_REBOOT_FAILED__; else echo __VPS_REBOOT_ALREADY__; fi
  exit 0
fi
if (sleep 2 && reboot) >/dev/null 2>&1 & then echo __VPS_REBOOT_SCHEDULED__;
elif shutdown -r +1; then echo __VPS_REBOOT_SCHEDULED__;
else touch "$state/reboot-failed"; echo __VPS_REBOOT_FAILED__; exit 1; fi
`;
    const result = await (deps.ssh ?? executeSsh)({ ip: input.ip, password: input.password, username: input.username ?? "root", command: input.username && input.username !== "root" ? "sudo -n bash -s" : "bash -s", stdin: script, timeoutMs: 20_000, mutation: true }, signal);
    if (result.code === 0 && result.output.includes("__VPS_REBOOT_SCHEDULED__")) return "scheduled";
    if (result.code === 0 && result.output.includes("__VPS_REBOOT_ALREADY__")) return "already_scheduled";
    return "failed";
}

export async function checkTcpPort(ip: string, port: number, signal?: AbortSignal): Promise<boolean> {
    validIp(ip);
    return new Promise((resolve) => {
        if (signal?.aborted) { resolve(false); return; }
        let finished = false;
        const socket = createConnection({ host: ip, port });
        const finish = (open: boolean): void => { if (finished) return; finished = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); socket.destroy(); resolve(open); };
        const abort = () => finish(false), timer = setTimeout(() => finish(false), port === 3389 ? 2500 : 5000);
        signal?.addEventListener("abort", abort, { once: true });
        socket.once("error", () => finish(false));
        if (port === 3389) {
            socket.once("connect", () => {
                const pdu = Buffer.from([
                    0x03, 0x00, 0x00, 0x13, 0x0e, 0xe0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x08, 0x00, 0x03, 0x00, 0x00, 0x00
                ]);
                socket.write(pdu);
            });
            socket.on("data", (chunk: Buffer) => {
                if (chunk.length >= 4 && chunk[0] === 0x03 && chunk[1] === 0x00) finish(true);
                else if (chunk.length > 0) finish(true);
            });
        } else {
            socket.once("connect", () => finish(true));
        }
    });
}
async function discoverInstallerLogUrl(input: { ip: string; windowsPassword: string }, signal: AbortSignal | undefined, deps: InstallerDependencies): Promise<string | undefined> {
    const result = await (deps.ssh ?? executeSsh)({ ip: input.ip, password: input.windowsPassword, username: "administrator",
        command: "tr ' ' '\\n' < /proc/cmdline | grep -E '^extra_web_(path|port)='", timeoutMs: 5000 }, signal);
    const path = result.output.match(/^extra_web_path=['"]?(\/[A-Za-z0-9]{8})['"]?\s*$/m)?.[1];
    const port = result.output.match(/^extra_web_port=['"]?(\d+)['"]?\s*$/m)?.[1] ?? "80";
    return result.code === 0 && path ? extractInstallerLogUrl(`http://IP:${port}${path}`, input.ip) : undefined;
}
async function checkInstallerLogPage(url: string, signal: AbortSignal | undefined, deps: InstallerDependencies): Promise<boolean> {
    const controller = new AbortController(), abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, 5000);
    try {
        if (signal?.aborted) return false;
        const response = await (deps.fetch ?? fetch)(url, { redirect: "error", signal: controller.signal });
        if (!response.ok || !response.body) { void response.body?.cancel().catch(() => {}); return false; }
        const reader = response.body.getReader(); let body = "";
        try {
            for (;;) {
                const part = await reader.read(); if (part.done) return false;
                body += Buffer.from(part.value).toString("utf8");
                if (body.includes("<title>Reinstall Logs</title>")) return true;
                if (body.length > 65536) return false;
            }
        } finally { await reader.cancel().catch(() => {}); }
    } catch { return false; }
    finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
}
export interface WindowsInspection { rdpOpen: boolean; loginVerified: false; logState: "ready" | "unavailable"; logUrl?: string; detail: string; }
/** One bounded poll; the persistent worker owns intervals, consecutive successes, and timeout/recovery policy. */
export async function inspectWindows(input: { ip: string; windowsPassword: string; logUrl?: string }, signal?: AbortSignal, deps: InstallerDependencies = {}): Promise<WindowsInspection> {
    validIp(input.ip);
    if (signal?.aborted) throw new InstallerError("cancelled");

    // External RDP is the readiness signal. Probe it first so an old installer
    // viewer cannot delay a VPS that is already reachable from the Internet.
    const rdpOpen = await (deps.tcp ?? checkTcpPort)(input.ip, 3389, signal);
    if (signal?.aborted) throw new InstallerError("cancelled");
    if (rdpOpen) {
        return {
            rdpOpen: true,
            loginVerified: false,
            logState: "unavailable",
            ...(input.logUrl ? { logUrl: input.logUrl } : {}),
            detail: "RDP merespons dari luar; menunggu satu pemeriksaan ulang untuk memastikan stabil.",
        };
    }

    let logUrl = input.logUrl ? extractInstallerLogUrl(input.logUrl, input.ip) : undefined;
    let logReady = logUrl ? await checkInstallerLogPage(logUrl, signal, deps) : false;
    if (!logUrl && !logReady) {
        try {
            const discovered = await discoverInstallerLogUrl(input, signal, deps);
            if (discovered) {
                logUrl = discovered;
                logReady = await checkInstallerLogPage(logUrl, signal, deps);
            }
        } catch { /* Installer SSH can disappear during reboot. */ }
    }
    if (signal?.aborted) throw new InstallerError("cancelled");
    if (logReady) {
        return {
            rdpOpen: false,
            loginVerified: false,
            logState: "ready",
            ...(logUrl ? { logUrl } : {}),
            detail: "Viewer log installer tersedia; instalasi Windows masih dipantau.",
        };
    }
    return {
        rdpOpen: false,
        loginVerified: false,
        logState: "unavailable",
        ...(logUrl ? { logUrl } : {}),
        detail: "RDP belum terjangkau dan viewer log belum tersedia; Windows masih boot atau menjalankan setup awal.",
    };
}
