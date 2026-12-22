import { isIPv4 } from "node:net";
import { buildUserData } from "../../vps/windowsInstaller.js";
import { asArray, asId, asNumber, asRecord, asString, asStrings, CloudHttp, type FetchLike, type Json } from "../http.js";
import { integrateMbps } from "../rules.js";
import {
  CloudProviderError, type CloudAccountInfo, type CloudProvider, type CloudRegion, type CloudServerInfo,
  type CloudSize, type CreateServerInput, type TrafficReading,
} from "../types.js";

const API = "https://api.digitalocean.com/v2";

function parseDroplet(value: unknown): CloudServerInfo {
  const droplet = asRecord(value);
  const networks = droplet.networks ? asRecord(droplet.networks) : {};
  const ip = (Array.isArray(networks.v4) ? networks.v4 : []).map(asRecord)
    .find((item) => item.type === "public" && isIPv4(asString(item.ip_address)))?.ip_address;
  const status = asString(droplet.status);
  return {
    id: asId(droplet.id),
    name: asString(droplet.name),
    status: status === "active" ? "running" : status === "off" || status === "archive" ? "off" : "pending",
    ...(typeof ip === "string" ? { ip } : {}),
  };
}

function seriesPoints(body: Json): [number, number][] {
  const data = asRecord(body.data);
  return asArray(data.result).flatMap((series) => asArray(asRecord(series).values).flatMap((point) => {
    if (!Array.isArray(point) || point.length < 2) return [];
    return [[Number(point[0]), Number(point[1])] as [number, number]];
  }));
}

export class DigitalOceanProvider implements CloudProvider {
  readonly name = "digitalocean" as const;
  private readonly http: CloudHttp;
  constructor(token: string, fetchImpl?: FetchLike) { this.http = new CloudHttp(API, token, fetchImpl); }

  private async list(path: string, key: string): Promise<unknown[]> {
    const rows: unknown[] = [];
    for (let page = 1; page <= 50; page += 1) {
      const body = await this.http.request(`${path}${path.includes("?") ? "&" : "?"}per_page=200&page=${page}`);
      const items = asArray(body[key]);
      rows.push(...items);
      // Page numbers are rebuilt locally; provider-supplied URLs are never followed with the token.
      const pages = body.links && asRecord(body.links).pages ? asRecord(asRecord(body.links).pages) : {};
      if (!pages.next || !items.length) return rows;
    }
    throw new CloudProviderError("api");
  }

  async account(): Promise<CloudAccountInfo> {
    const account = asRecord((await this.http.request("/account")).account);
    const team = account.team ? asRecord(account.team) : undefined;
    const uuid = asString(team?.uuid) || asString(account.uuid);
    if (!uuid) throw new CloudProviderError("api");
    const status = asString(account.status);
    return {
      identity: uuid,
      name: (asString(team?.name) || asString(account.name)).slice(0, 80),
      status: status === "active" || status === "warning" || status === "locked" ? status : "unknown",
      serverLimit: typeof account.droplet_limit === "number" ? account.droplet_limit : null,
    };
  }

  async sizes(): Promise<CloudSize[]> {
    return (await this.list("/sizes", "sizes")).map(asRecord).filter((size) => size.available === true && !asString(size.slug).startsWith("gpu")).map((size) => ({
      slug: asString(size.slug), vcpus: asNumber(size.vcpus), memoryMb: asNumber(size.memory), diskGb: asNumber(size.disk),
      monthlyUsd: asNumber(size.price_monthly), regions: asStrings(size.regions),
    }));
  }

  async regions(): Promise<CloudRegion[]> {
    return (await this.list("/regions", "regions")).map(asRecord).filter((region) => region.available === true)
      .map((region) => ({ slug: asString(region.slug), name: asString(region.name) }));
  }

  async listServers(): Promise<CloudServerInfo[]> {
    return [...new Map((await this.list("/droplets", "droplets")).map(parseDroplet).map((server) => [server.id, server])).values()];
  }

  async findServerByName(name: string): Promise<CloudServerInfo | null> {
    const found = (await this.list(`/droplets?name=${encodeURIComponent(name)}`, "droplets")).map(parseDroplet);
    return found.find((server) => server.name === name) ?? null;
  }

  async getServer(id: string): Promise<CloudServerInfo | null> {
    try {
      return parseDroplet((await this.http.request(`/droplets/${encodeURIComponent(id)}`)).droplet);
    } catch (error: unknown) {
      if (error instanceof CloudProviderError && error.kind === "not_found") return null;
      throw error;
    }
  }

  async createServer(input: CreateServerInput): Promise<CloudServerInfo> {
    const body = await this.http.request("/droplets", "POST", {
      name: input.name, region: input.region, size: input.size, image: input.image,
      user_data: buildUserData(input.rootPassword), backups: false, ipv6: false, monitoring: true, tags: ["bot-store"],
   }, [input.rootPassword]);
    try {
      return parseDroplet(body.droplet);
    } catch {
      throw new CloudProviderError("api", true);
    }
  }

  async powerOn(id: string): Promise<void> { await this.http.request(`/droplets/${encodeURIComponent(id)}/actions`, "POST", { type: "power_on" }); }
  /** Power cycle, because an unreachable guest cannot answer a graceful reboot. */
  async reboot(id: string): Promise<void> { await this.http.request(`/droplets/${encodeURIComponent(id)}/actions`, "POST", { type: "power_cycle" }); }

  async deleteServer(id: string): Promise<void> {
    try {
      await this.http.request(`/droplets/${encodeURIComponent(id)}`, "DELETE");
    } catch (error: unknown) {
      if (!(error instanceof CloudProviderError && error.kind === "not_found")) throw error;
    }
  }

  async accountTraffic(): Promise<{ usedGb: number; quotaGb: number }> {
    const current = asRecord((await this.http.request("/billing/my/bandwidth_usage")).current);
    const usedGb = Number(current.usage_gb), quotaGb = Number(current.quota_gb);
    if (!Number.isFinite(usedGb) || !Number.isFinite(quotaGb)) throw new CloudProviderError("api");
    return { usedGb, quotaGb };
  }

  async serverTraffic(id: string, since: Date, until: Date): Promise<TrafficReading> {
    const read = async (direction: "inbound" | "outbound"): Promise<number> => integrateMbps(seriesPoints(await this.http.request(
      `/monitoring/metrics/droplet/bandwidth?host_id=${encodeURIComponent(id)}&interface=public&direction=${direction}`
      + `&start=${Math.floor(since.getTime() / 1000)}&end=${Math.floor(until.getTime() / 1000)}`,
    )));
    const [inBytes, outBytes] = await Promise.all([read("inbound"), read("outbound")]);
    return { mode: "add", inBytes, outBytes, estimated: true };
  }
}
