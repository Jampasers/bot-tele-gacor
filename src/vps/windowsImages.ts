import { InstallerError } from "./installerError.js";

export type WindowsBootMode = "bios" | "efi";

export interface WindowsDdImage {
  bios: string;
  efi: string;
}

type WindowsDdOs = "windows2012r2" | "windows2016" | "windows2019" | "windows2022" | "windows2025" | "windows10"
  | "windows10atlas" | "windows10ghost" | "windows11atlas" | "windows11ghost";

interface WindowsImageDefinition {
  bios?: string;
  efi?: string;
  fallbackBios?: string;
  fallbackEfi?: string;
  env: Readonly<Record<WindowsBootMode, string>>;
}

const WINDOWS_DD_IMAGES: Readonly<Record<WindowsDdOs, WindowsImageDefinition>> = Object.freeze({
  windows2012r2: {
    bios: "https://windows.dankastur.com/win2012r2-bios.vhd.zst",
    efi: "https://windows.dankastur.com/win2012r2-uefi.vhd.zst",
    fallbackBios: "https://dl.lamp.sh/vhd/en_win2012r2.xz",
    fallbackEfi: "https://dl.lamp.sh/vhd/en_win2012r2_uefi.xz",
    env: { bios: "VPS_WIN2012R2_BIOS_URL", efi: "VPS_WIN2012R2_EFI_URL" },
  },
  windows2016: {
    bios: "https://windows.dankastur.com/2016-bios.vhd.zst",
    efi: "https://windows.dankastur.com/2016-uefi.vhdx.zst",
    fallbackBios: "https://dl.lamp.sh/vhd/en_win2016.xz",
    fallbackEfi: "https://dl.lamp.sh/vhd/en_win2016_uefi.xz",
    env: { bios: "VPS_WIN2016_BIOS_URL", efi: "VPS_WIN2016_EFI_URL" },
  },
  windows2019: {
    bios: "https://windows.dankastur.com/win2019-bios.vhd.zst",
    efi: "https://windows.dankastur.com/win2019-uefi.vhd.zst",
    fallbackBios: "https://dl.lamp.sh/vhd/en_win2019.xz",
    fallbackEfi: "https://dl.lamp.sh/vhd/en_win2019_uefi.xz",
    env: { bios: "VPS_WIN2019_BIOS_URL", efi: "VPS_WIN2019_EFI_URL" },
  },
  windows2022: {
    bios: "https://windows.dankastur.com/2022-bios.vhd.zst",
    efi: "https://windows.dankastur.com/2022-uefi.vhdx.zst",
    fallbackBios: "https://dl.lamp.sh/vhd/en-us_win2022.xz",
    fallbackEfi: "https://dl.lamp.sh/vhd/en-us_win2022_uefi.xz",
    env: { bios: "VPS_WIN2022_BIOS_URL", efi: "VPS_WIN2022_EFI_URL" },
  },
  windows2025: {
    bios: "https://dl.lamp.sh/vhd/en-us_win2025.xz",
    efi: "https://dl.lamp.sh/vhd/en-us_win2025_uefi.xz",
    env: { bios: "VPS_WIN2025_BIOS_URL", efi: "VPS_WIN2025_EFI_URL" },
  },
  windows10: {
    bios: "https://windows.dankastur.com/w10-bios.vhd.zst",
    efi: "https://windows.dankastur.com/w10-uefi.vhdx.zst",
    fallbackBios: "https://dl.lamp.sh/vhd/en-us_windows10_ltsc.xz",
    fallbackEfi: "https://dl.lamp.sh/vhd/en-us_win10_ltsc_uefi.xz",
    env: { bios: "VPS_WIN10_BIOS_URL", efi: "VPS_WIN10_EFI_URL" },
  },
  windows10atlas: {
    env: { bios: "VPS_WIN10_ATLAS_BIOS_URL", efi: "VPS_WIN10_ATLAS_EFI_URL" },
  },
  windows10ghost: {
    env: { bios: "VPS_WIN10_GHOST_BIOS_URL", efi: "VPS_WIN10_GHOST_EFI_URL" },
  },
  windows11atlas: {
    env: { bios: "VPS_WIN11_ATLAS_BIOS_URL", efi: "VPS_WIN11_ATLAS_EFI_URL" },
  },
  windows11ghost: {
    env: { bios: "VPS_WIN11_GHOST_BIOS_URL", efi: "VPS_WIN11_GHOST_EFI_URL" },
  },
});

function isWindowsDdOs(value: string): value is WindowsDdOs {
  return Object.hasOwn(WINDOWS_DD_IMAGES, value);
}

/** Reject input that URL parsers normalize away or that could obscure shell intent. */
export function validateWindowsImageUrl(value: string): string {
  if (!value || value !== value.trim() || value.length > 2048 || /[\u0000-\u0020\u007f`$;|<>\\]/.test(value)) {
    throw new InstallerError("validation");
  }
  try {
    const parsed = new URL(value);
    if (!(["http:", "https:"] as string[]).includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) {
      throw new InstallerError("validation");
    }
  } catch (error) {
    if (error instanceof InstallerError) throw error;
    throw new InstallerError("validation");
  }
  return value;
}

function mirrorImageUrl(defaultUrl: string, env: NodeJS.ProcessEnv): string | undefined {
  const base = env.VPS_WINDOWS_IMAGE_MIRROR_BASE_URL?.trim();
  if (!base) return undefined;
  const format = (env.VPS_WINDOWS_IMAGE_MIRROR_FORMAT ?? "zst").trim().toLowerCase();
  if (format !== "xz" && format !== "zst") throw new InstallerError("validation");
  const filename = new URL(defaultUrl).pathname.split("/").at(-1);
  if (!filename?.endsWith(".xz") && !filename?.endsWith(".zst")) throw new InstallerError("validation");
  const compressedExt = filename.endsWith(".xz") ? ".xz" : ".zst";
  const mirroredName = filename.slice(0, -compressedExt.length) + `.${format}`;
  return validateWindowsImageUrl(`${base.replace(/\/+$/, "")}/${mirroredName}`);
}

export function resolveWindowsDdImageCandidates(
  os: string,
  bootMode: WindowsBootMode,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (!isWindowsDdOs(os) || (bootMode !== "bios" && bootMode !== "efi")) throw new InstallerError("validation");
  const definition = WINDOWS_DD_IMAGES[os];
  const envName = definition.env[bootMode];
  const candidates: string[] = [];
  if (env[envName] !== undefined) candidates.push(validateWindowsImageUrl(env[envName]!));
  const defaultUrl = definition[bootMode];
  if (defaultUrl) {
    const mirror = mirrorImageUrl(defaultUrl, env);
    if (mirror) candidates.push(mirror);
    candidates.push(validateWindowsImageUrl(defaultUrl));
  }
  const fallbackUrl = bootMode === "efi" ? definition.fallbackEfi : definition.fallbackBios;
  if (fallbackUrl) candidates.push(validateWindowsImageUrl(fallbackUrl));
  if (!candidates.length) throw new InstallerError("validation");
  return [...new Set(candidates)];
}

export function resolveWindowsDdImage(
  os: string,
  bootMode: WindowsBootMode,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveWindowsDdImageCandidates(os, bootMode, env)[0]!;
}
