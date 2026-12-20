import { isIP } from "node:net";

const API = "https://api.digitalocean.com/v2";
type Json = Record<string, unknown>;

export type DigitalOceanErrorKind =
  | "invalid_token"
  | "permission"
  | "rate_limit"
  | "timeout"
  | "network"
  | "api"
  | "validation"
  | "cancelled";

const ERROR_MESSAGES: Record<DigitalOceanErrorKind, string> = {
  invalid_token: "Token DigitalOcean tidak valid atau sudah kedaluwarsa.",
  permission: "Izin token DigitalOcean tidak cukup (butuh akses read + write).",
  rate_limit: "Batas request DigitalOcean tercapai. Coba lagi sebentar lagi.",
  timeout: "Request ke API DigitalOcean melewati batas waktu.",
  network: "Koneksi ke API DigitalOcean terputus.",
  api: "Respons API DigitalOcean tidak valid.",
  validation: "Pilihan region/size/image tidak tersedia di akun DigitalOcean ini.",
  cancelled: "Operasi DigitalOcean dibatalkan.",
};

/** Never attach raw provider responses, tokens, or request headers to errors. */
export class DigitalOceanError extends Error {
  constructor(
    public readonly kind: DigitalOceanErrorKind,
    public readonly uncertain = false,
    public readonly httpStatus?: number,
  ) {
    super(ERROR_MESSAGES[kind]);
    this.name = "DigitalOceanError";
  }
}

export interface DoAccount {
  identity: string;
  uuid: string;
  teamUuid?: string;
  teamName?: string;
  status: "active" | "warning" | "locked" | "unknown";
  statusMessage: string;
  dropletLimit?: number;
}

export interface DoDroplet {
  id: number;
  name: string;
  status: string;
  locked: boolean;
  tags: string[];
  publicIp?: string;
  region?: string;
  size?: string;
  createdAt?: string;
}

export interface DoRegion {
  slug: string;
  name: string;
  available: boolean;
  sizes: string[];
}

export interface DoSize {
  slug: string;
  available: boolean;
  regions: string[];
  memory: number; // MB
  vcpus: number;
  disk: number; // GB
  priceMonthly: number;
}

export interface DoImage {
  id: number;
  slug: string;
  name: string;
  distribution: string;
  regions: string[];
  minDiskSize: number; // GB
  status: string;
}

export interface CreateDropletInput {
  name: string;
  region: string;
  size: string;
  image: string;
  userData: string;
  tags?: string[];
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

function record(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new DigitalOceanError("api");
  }
  return value as Json;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function positive(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new DigitalOceanError("api");
  }
  return value;
}

function nonnegative(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function parseDroplet(value: unknown): DoDroplet {
  const d = record(value);
  const networks = d.networks ? record(d.networks) : undefined;
  const v4: unknown[] = networks && Array.isArray(networks.v4) ? networks.v4 : [];
  const publicIp = v4
    .map(record)
    .find((n) => n.type === "public" && isIP(str(n.ip_address)) === 4)?.ip_address;

  return {
    id: positive(d.id),
    name: str(d.name),
    status: str(d.status),
    locked: d.locked === true,
    tags: strings(d.tags),
    ...(typeof publicIp === "string" ? { publicIp } : {}),
    ...(d.region && str(record(d.region).slug) ? { region: str(record(d.region).slug) } : {}),
    ...(str(d.size_slug) ? { size: str(d.size_slug) } : {}),
    ...(str(d.created_at) ? { createdAt: str(d.created_at) } : {}),
  };
}

function quoteShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Cloud-init bash script enabling root password SSH login on freshly provisioned
 * DigitalOcean Linux/Ubuntu droplets (same approach used in bot-tele).
 */
export function buildRootPasswordUserData(password: string): string {
  if (
    password.length < 12 ||
    password.length > 128 ||
    /[\r\n\0]/.test(password)
  ) {
    throw new DigitalOceanError("validation");
  }
  return `#!/bin/bash
set -eu
printf '%s\\n' ${quoteShell(`root:${password}`)} | chpasswd
passwd -u root || true
mkdir -p /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/00-password-login.conf <<'SSHCONFIG'
PasswordAuthentication yes
PermitRootLogin yes
SSHCONFIG
if [ -f /etc/ssh/sshd_config ]; then
  if grep -qE '^[# ]*PasswordAuthentication' /etc/ssh/sshd_config; then
    sed -i 's/^[# ]*PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config
  else
    echo 'PasswordAuthentication yes' >> /etc/ssh/sshd_config
  fi
  if grep -qE '^[# ]*PermitRootLogin' /etc/ssh/sshd_config; then
    sed -i 's/^[# ]*PermitRootLogin.*/PermitRootLogin yes/' /etc/ssh/sshd_config
  else
    echo 'PermitRootLogin yes' >> /etc/ssh/sshd_config
  fi
fi
/usr/sbin/sshd -t
systemctl restart ssh || systemctl restart sshd
`;
}

export interface SizeRequirement {
  minStorageGB?: number;
  minRamGB?: number;
  minCpuCores?: number;
}

export function formatDoSizeLabel(size: Pick<DoSize, "vcpus" | "memory" | "disk" | "priceMonthly">): string {
  const ramGb = size.memory >= 1024
    ? `${Number.isInteger(size.memory / 1024) ? size.memory / 1024 : (size.memory / 1024).toFixed(1)}GB`
    : `${size.memory}MB`;
  return `${size.vcpus}C / ${ramGb} / ${size.disk}GB · $${size.priceMonthly}/mo`;
}

export function filterEligibleSizes(
  sizes: DoSize[],
  region: Pick<DoRegion, "slug" | "sizes">,
  req: SizeRequirement = {},
): DoSize[] {
  const minDisk = req.minStorageGB ?? 0;
  const minRamMb = (req.minRamGB ?? 0) * 1024;
  const minCpu = req.minCpuCores ?? 0;

  return sizes
    .filter((s) => {
      if (!s.available) return false;
      if (!s.regions.includes(region.slug)) return false;
      if (region.sizes.length > 0 && !region.sizes.includes(s.slug)) return false;
      if (s.disk < minDisk) return false;
      if (s.memory < minRamMb) return false;
      if (s.vcpus < minCpu) return false;
      return true;
    })
    .sort((a, b) =>
      a.priceMonthly - b.priceMonthly ||
      a.vcpus - b.vcpus ||
      a.memory - b.memory ||
      a.disk - b.disk ||
      a.slug.localeCompare(b.slug),
    );
}

export function filterEligibleLinuxImages(images: DoImage[], regionSlug: string): DoImage[] {
  return images
    .filter((img) => {
      if (!img.slug) return false;
      if (img.status && img.status !== "available") return false;
      if (!img.regions.includes(regionSlug)) return false;
      return true;
    })
    .sort((a, b) => {
      const distCmp = a.distribution.localeCompare(b.distribution);
      if (distCmp !== 0) return distCmp;
      return b.name.localeCompare(a.name, undefined, { numeric: true });
    });
}

/**
 * Picks the best available Ubuntu x64 image slug for Windows base droplet provisioning
 * in the selected region. Prefers Ubuntu 24.04 LTS, then 22.04 LTS, then newest Ubuntu x64.
 */
export function pickBestUbuntuImage(images: DoImage[], regionSlug: string): DoImage | undefined {
  const ubuntuImages = images.filter(
    (img) =>
      img.slug.startsWith("ubuntu-") &&
      img.slug.endsWith("-x64") &&
      (!img.status || img.status === "available") &&
      img.regions.includes(regionSlug),
  );
  if (!ubuntuImages.length) return undefined;

  const preferred = ["ubuntu-24-04-x64", "ubuntu-22-04-x64", "ubuntu-25-04-x64", "ubuntu-20-04-x64"];
  for (const slug of preferred) {
    const match = ubuntuImages.find((img) => img.slug === slug);
    if (match) return match;
  }
  return ubuntuImages.sort((a, b) => b.slug.localeCompare(a.slug, undefined, { numeric: true }))[0];
}

export function filterEligibleRegions(
  regions: DoRegion[],
  sizes: DoSize[],
  images: DoImage[],
  osFamily: "windows" | "linux",
  req: SizeRequirement = {},
): DoRegion[] {
  return regions
    .filter((region) => {
      if (!region.available) return false;
      const eligibleSizes = filterEligibleSizes(sizes, region, req);
      if (!eligibleSizes.length) return false;
      if (osFamily === "windows") {
        return Boolean(pickBestUbuntuImage(images, region.slug));
      }
      return filterEligibleLinuxImages(images, region.slug).length > 0;
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Per-request DigitalOcean API client. Never logs or persists the bearer token. */
export class DigitalOceanClient {
  readonly #token: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;

  constructor(token: string, options: { fetch?: FetchLike; timeoutMs?: number } = {}) {
    const trimmed = token.trim();
    if (!trimmed || /[\r\n\0]/.test(trimmed) || trimmed.length > 1024) {
      throw new DigitalOceanError("invalid_token");
    }
    this.#token = trimmed;
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? 20_000, 60_000));
  }

  private safeText(value: unknown): string {
    return str(value)
      .split(this.#token)
      .join("[REDACTED]")
      .replace(/dop_v1_[A-Za-z0-9_-]+/g, "[REDACTED]")
      .replace(/[\x00-\x1f\x7f]/g, " ")
      .slice(0, 500);
  }

  private async request(path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<Json> {
    if (signal?.aborted) throw new DigitalOceanError("cancelled");
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#timeoutMs);
    const mutation = method !== "GET";
    try {
      const response = await this.#fetch(`${API}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.#token}`,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
        redirect: "error",
      });

      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        const kind: DigitalOceanErrorKind =
          response.status === 401
            ? "invalid_token"
            : response.status === 403
              ? "permission"
              : response.status === 429
                ? "rate_limit"
                : response.status === 408
                  ? "timeout"
                  : response.status === 400 || response.status === 422
                    ? "validation"
                    : "api";
        throw new DigitalOceanError(
          kind,
          mutation && (response.status >= 500 || response.status === 408),
          response.status,
        );
      }

      if (method === "DELETE" && response.status === 204) return {};

      const text = await response.text();
      if (text.length > 8 * 1024 * 1024) {
        throw new DigitalOceanError("api", mutation);
      }
      return record(JSON.parse(text) as unknown);
    } catch (error: unknown) {
      if (error instanceof DigitalOceanError) {
        if (mutation && error.httpStatus === undefined && !error.uncertain) {
          throw new DigitalOceanError(error.kind, true);
        }
        throw error;
      }
      if (timedOut) throw new DigitalOceanError("timeout", mutation);
      if (signal?.aborted) throw new DigitalOceanError("cancelled", mutation);
      throw new DigitalOceanError(error instanceof SyntaxError ? "api" : "network", mutation);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  private async list(path: string, key: string, signal?: AbortSignal): Promise<unknown[]> {
    const rows: unknown[] = [];
    for (let page = 1; page <= 50; page += 1) {
      const sep = path.includes("?") ? "&" : "?";
      const data = await this.request(`${path}${sep}per_page=200&page=${page}`, "GET", undefined, signal);
      if (!Array.isArray(data[key])) throw new DigitalOceanError("api");
      const items = data[key];
      rows.push(...items);
      const links = data.links ? record(data.links) : undefined;
      const pages = links?.pages ? record(links.pages) : undefined;
      const total = data.meta ? record(data.meta).total : undefined;
      if (!pages?.next && (typeof total === "number" ? rows.length >= total : items.length < 200)) {
        return rows;
      }
      if (items.length === 0) return rows;
    }
    return rows;
  }

  async account(signal?: AbortSignal): Promise<DoAccount> {
    const a = record((await this.request("/account", "GET", undefined, signal)).account);
    const uuid = str(a.uuid);
    const team = a.team ? record(a.team) : undefined;
    const teamUuid = str(team?.uuid);
    if (!uuid || (team && !teamUuid)) throw new DigitalOceanError("api");
    return {
      identity: teamUuid ? `team:${teamUuid}` : `account:${uuid}`,
      uuid,
      ...(teamUuid ? { teamUuid, teamName: this.safeText(team?.name) } : {}),
      status:
        a.status === "active" || a.status === "warning" || a.status === "locked"
          ? a.status
          : "unknown",
      statusMessage: this.safeText(a.status_message),
      ...(typeof a.droplet_limit === "number" && Number.isSafeInteger(a.droplet_limit) && a.droplet_limit >= 0
        ? { dropletLimit: a.droplet_limit }
        : {}),
    };
  }

  async regions(signal?: AbortSignal): Promise<DoRegion[]> {
    return (await this.list("/regions", "regions", signal)).map((value) => {
      const r = record(value);
      return {
        slug: str(r.slug),
        name: this.safeText(r.name),
        available: r.available === true,
        sizes: strings(r.sizes),
      };
    });
  }

  async sizes(signal?: AbortSignal): Promise<DoSize[]> {
    return (await this.list("/sizes", "sizes", signal)).map((value) => {
      const s = record(value);
      return {
        slug: str(s.slug),
        available: s.available === true,
        regions: strings(s.regions),
        memory: positive(s.memory),
        vcpus: positive(s.vcpus),
        disk: positive(s.disk),
        priceMonthly: nonnegative(s.price_monthly),
      };
    });
  }

  async images(signal?: AbortSignal): Promise<DoImage[]> {
    return (await this.list("/images?type=distribution", "images", signal)).map((value) => {
      const i = record(value);
      return {
        id: positive(i.id),
        slug: str(i.slug),
        name: this.safeText(i.name),
        distribution: this.safeText(i.distribution),
        regions: strings(i.regions),
        minDiskSize: nonnegative(i.min_disk_size),
        status: str(i.status),
      };
    });
  }

  async createDroplet(input: CreateDropletInput, signal?: AbortSignal): Promise<DoDroplet> {
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(input.name) ||
      !input.userData ||
      !input.region ||
      !input.size ||
      !input.image
    ) {
      throw new DigitalOceanError("validation");
    }
    const response = await this.request(
      "/droplets",
      "POST",
      {
        name: input.name,
        region: input.region,
        size: input.size,
        image: input.image,
        user_data: input.userData,
        backups: false,
        ipv6: false,
        monitoring: true,
        ...(input.tags?.length ? { tags: input.tags } : {}),
      },
      signal,
    );
    try {
      return parseDroplet(response.droplet);
    } catch {
      throw new DigitalOceanError("api", true);
    }
  }

  async getDroplet(id: number, signal?: AbortSignal): Promise<DoDroplet> {
    return parseDroplet((await this.request(`/droplets/${positive(id)}`, "GET", undefined, signal)).droplet);
  }

  async deleteDroplet(id: number, signal?: AbortSignal): Promise<void> {
    await this.request(`/droplets/${positive(id)}`, "DELETE", undefined, signal);
  }

  async deleteDropletSafe(id: number, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.deleteDroplet(id, signal);
      return true;
    } catch (error: unknown) {
      if (error instanceof DigitalOceanError && error.httpStatus === 404) {
        return true;
      }
      return false;
    }
  }
}
