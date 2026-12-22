export const cloudProviderNames = ["digitalocean", "linode"] as const;
export type CloudProviderName = (typeof cloudProviderNames)[number];

export const PROVIDER_LABELS: Readonly<Record<CloudProviderName, string>> = {
  digitalocean: "DigitalOcean",
  linode: "Linode",
};

export type CloudErrorKind =
  | "invalid_token" | "permission" | "rate_limit" | "limit_reached" | "validation" | "unavailable"
  | "not_found" | "timeout" | "network" | "api";

const ERROR_MESSAGES: Record<CloudErrorKind, string> = {
  invalid_token: "API key tidak valid atau sudah dicabut.",
  permission: "Izin API key tidak cukup untuk aksi ini.",
  rate_limit: "Batas request provider tercapai. Coba lagi nanti.",
  limit_reached: "Limit server di akun provider sudah habis.",
  validation: "Provider menolak pilihan spek, region, atau OS.",
  unavailable: "Spek ini sedang tidak tersedia di region tersebut.",
  not_found: "Server tidak ditemukan di provider.",
  timeout: "Provider tidak menjawab tepat waktu.",
  network: "Koneksi ke provider terputus.",
  api: "Respons provider tidak dapat dipastikan.",
};

/**
 * The message is fixed text plus, when the provider gave one, its short reason with the token and passwords
 * already removed. Buyers never see these messages; they reach admin screens, admin alerts and logs.
 */
export class CloudProviderError extends Error {
  constructor(
    readonly kind: CloudErrorKind,
    /** True when a mutation may have been applied even though it did not succeed visibly. */
    readonly uncertain = false,
    readonly httpStatus?: number,
    readonly detail = "",
  ) {
    super(ERROR_MESSAGES[kind] + (detail ? ` (${detail})` : ""));
    this.name = "CloudProviderError";
  }
}

export type CloudAccountStatus = "active" | "warning" | "locked" | "unknown";

export interface CloudAccountInfo {
  identity: string;
  name: string;
  status: CloudAccountStatus;
  /** Null when the provider has no API for it (Linode). */
  serverLimit: number | null;
}

export interface CloudSize {
  slug: string;
  vcpus: number;
  memoryMb: number;
  diskGb: number;
  monthlyUsd: number;
  /** Empty means the provider does not restrict this size per region. */
  regions: string[];
}

export interface CloudRegion { slug: string; name: string }

export interface CloudServerInfo {
  id: string;
  name: string;
  status: "running" | "off" | "pending";
  ip?: string;
}

export interface CreateServerInput {
  name: string;
  region: string;
  size: string;
  image: string;
  rootPassword: string;
}

export interface TrafficReading {
  /** "add": bytes inside the requested window. "replace": provider's running total for this month. */
  mode: "add" | "replace";
  inBytes: number;
  outBytes: number;
  estimated: boolean;
}

export interface CloudProvider {
  readonly name: CloudProviderName;
  account(): Promise<CloudAccountInfo>;
  sizes(): Promise<CloudSize[]>;
  regions(): Promise<CloudRegion[]>;
  listServers(): Promise<CloudServerInfo[]>;
  findServerByName(name: string): Promise<CloudServerInfo | null>;
  getServer(id: string): Promise<CloudServerInfo | null>;
  createServer(input: CreateServerInput): Promise<CloudServerInfo>;
  powerOn(id: string): Promise<void>;
  reboot(id: string): Promise<void>;
  /** Only for hosts that boot a kernel themselves (Linode): start from the disk's own MBR from the next boot on. */
  useDiskBoot?(id: string): Promise<void>;
  /** Resolves when the server is gone, including when it was already gone. */
  deleteServer(id: string): Promise<void>;
  accountTraffic(): Promise<{ usedGb: number; quotaGb: number }>;
  serverTraffic(id: string, since: Date, until: Date): Promise<TrafficReading>;
}

export interface CloudLinuxOs { key: string; name: string; images: Record<CloudProviderName, string> }

export const LINUX_OS: readonly CloudLinuxOs[] = [
  { key: "ubuntu24", name: "Ubuntu 24.04 LTS", images: { digitalocean: "ubuntu-24-04-x64", linode: "linode/ubuntu24.04" } },
  { key: "ubuntu22", name: "Ubuntu 22.04 LTS", images: { digitalocean: "ubuntu-22-04-x64", linode: "linode/ubuntu22.04" } },
  { key: "debian13", name: "Debian 13", images: { digitalocean: "debian-13-x64", linode: "linode/debian13" } },
  { key: "debian12", name: "Debian 12", images: { digitalocean: "debian-12-x64", linode: "linode/debian12" } },
];

/** Windows is written over a plain Ubuntu server by the existing installer. */
export const WINDOWS_BASE_OS = "ubuntu24";
