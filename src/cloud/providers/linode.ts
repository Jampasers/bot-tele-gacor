import { isIPv4 } from "node:net";
import { asArray, asId, asNumber, asRecord, asString, asStrings, CloudHttp, type FetchLike } from "../http.js";
import {
  CloudProviderError, type CloudAccountInfo, type CloudProvider, type CloudRegion, type CloudServerInfo,
  type CloudSize, type CreateServerInput, type TrafficReading,
} from "../types.js";

const API = "https://api.linode.com/v4";

function parseInstance(value: unknown): CloudServerInfo {
  const instance = asRecord(value);
  const status = asString(instance.status);
  const ip = asStrings(instance.ipv4).find((item) => isIPv4(item) && !item.startsWith("192.168."));
  return {
    id: asId(instance.id),
    name: asString(instance.label),
    status: status === "running" ? "running" : status === "offline" || status === "stopped" ? "off" : "pending",
    ...(ip ? { ip } : {}),
  };
}

export class LinodeProvider implements CloudProvider {
  readonly name = "linode" as const;
  private readonly http: CloudHttp;
  constructor(token: string, fetchImpl?: FetchLike) { this.http = new CloudHttp(API, token, fetchImpl); }

  private async list(path: string): Promise<unknown[]> {
    const rows: unknown[] = [];
    for (let page = 1; page <= 50; page += 1) {
      const body = await this.http.request(`${path}?page=${page}&page_size=500`);
      rows.push(...asArray(body.data));
      if (page >= asNumber(body.pages)) return rows;
    }
    throw new CloudProviderError("api");
  }

  async account(): Promise<CloudAccountInfo> {
    const account = await this.http.request("/account");
    const identity = asString(account.euuid) || asString(account.email);
    if (!identity) throw new CloudProviderError("api");
    return { identity, name: asString(account.company).slice(0, 80), status: "active", serverLimit: null };
  }

  /** Regions where this account can create each plan now. Null when Linode does not say, so nothing is hidden. */
  private async availability(): Promise<Map<string, string[]> | null> {
    try {
      const open = new Map<string, string[]>();
      for (const row of (await this.list("/regions/availability")).map(asRecord)) {
        const plan = asString(row.plan), region = asString(row.region);
        if (!open.has(plan)) open.set(plan, []);
        if (row.available === true && region) open.get(plan)!.push(region);
      }
      return open;
    } catch {
      return null;
    }
  }

  async sizes(): Promise<CloudSize[]> {
    const [types, open] = await Promise.all([this.list("/linode/types"), this.availability()]);
    return types.map(asRecord)
      .filter((type) => ["nanode", "standard", "dedicated", "highmem", "premium"].includes(asString(type.class)))
      .map((type) => ({
        slug: asString(type.id), vcpus: asNumber(type.vcpus), memoryMb: asNumber(type.memory), diskGb: Math.floor(asNumber(type.disk) / 1024),
        monthlyUsd: asNumber(asRecord(type.price).monthly), regions: open?.get(asString(type.id)) ?? [],
      }))
      // A plan listed by Linode but open in no region cannot be sold at all.
      .filter((size) => !open?.has(size.slug) || size.regions.length > 0);
  }

  async regions(): Promise<CloudRegion[]> {
    return (await this.list("/regions")).map(asRecord)
      .filter((region) => asString(region.status) === "ok" && asStrings(region.capabilities).includes("Linodes") && (region.site_type === undefined || region.site_type === "core"))
      .map((region) => ({ slug: asString(region.id), name: asString(region.label) }));
  }

  async listServers(): Promise<CloudServerInfo[]> { return (await this.list("/linode/instances")).map(parseInstance); }
  async findServerByName(name: string): Promise<CloudServerInfo | null> {
    return (await this.listServers()).find((server) => server.name === name) ?? null;
  }

  async getServer(id: string): Promise<CloudServerInfo | null> {
    try {
      return parseInstance(await this.http.request(`/linode/instances/${encodeURIComponent(id)}`));
    } catch (error: unknown) {
      if (error instanceof CloudProviderError && error.kind === "not_found") return null;
      throw error;
    }
  }

  async createServer(input: CreateServerInput): Promise<CloudServerInfo> {
    const body = await this.http.request("/linode/instances", "POST", {
      label: input.name, region: input.region, type: input.size, image: input.image,
      root_pass: input.rootPassword, booted: true, backups_enabled: false, tags: ["bot-store"],
   }, [input.rootPassword]);
    try {
      return parseInstance(body);
    } catch {
      throw new CloudProviderError("api", true);
    }
  }

  async powerOn(id: string): Promise<void> { await this.http.request(`/linode/instances/${encodeURIComponent(id)}/boot`, "POST", {}); }
  async reboot(id: string): Promise<void> { await this.http.request(`/linode/instances/${encodeURIComponent(id)}/reboot`, "POST", {}); }

  async useDiskBoot(id: string): Promise<void> {
    const path = `/linode/instances/${encodeURIComponent(id)}/configs`;
    const configs = await this.list(path);
    if (configs.length !== 1) throw new CloudProviderError("validation");
    await this.http.request(`${path}/${asId(asRecord(configs[0]).id)}`, "PUT", {
      kernel: "linode/direct-disk",
      // These edit Linux files on the disk at boot and have nothing to do on Windows.
      helpers: { updatedb_disabled: false, distro: false, modules_dep: false, network: false, devtmpfs_automount: false },
    });
  }

  async deleteServer(id: string): Promise<void> {
    try {
      await this.http.request(`/linode/instances/${encodeURIComponent(id)}`, "DELETE");
    } catch (error: unknown) {
      if (!(error instanceof CloudProviderError && error.kind === "not_found")) throw error;
    }
  }

  async accountTraffic(): Promise<{ usedGb: number; quotaGb: number }> {
    const body = await this.http.request("/account/transfer");
    if (typeof body.used !== "number" || typeof body.quota !== "number") throw new CloudProviderError("api");
    return { usedGb: body.used, quotaGb: body.quota };
  }

  async serverTraffic(id: string): Promise<TrafficReading> {
    const body = await this.http.request(`/linode/instances/${encodeURIComponent(id)}/transfer`);
    if (typeof body.used !== "number") throw new CloudProviderError("api");
    // Linode reports one combined figure, already in bytes, for the current month.
    return { mode: "replace", inBytes: 0, outBytes: body.used, estimated: false };
  }
}
