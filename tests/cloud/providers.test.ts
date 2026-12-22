import { describe, expect, it, vi } from "vitest";
import { createProvider } from "../../src/cloud/providers/index.js";
import { CloudProviderError, type CloudProviderName } from "../../src/cloud/types.js";

const TOKEN = "secret-token-value";
const PASSWORD = "Abcdefgh1234567!xyz";
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
const droplet = { id: 12, name: "ord-1-1", status: "active", networks: { v4: [{ type: "private", ip_address: "10.0.0.2" }, { type: "public", ip_address: "203.0.113.5" }] } };
const instance = { id: 12, label: "ord-1-1", status: "running", ipv4: ["192.168.1.2", "203.0.113.5"] };

async function failure(promise: Promise<unknown>): Promise<CloudProviderError> {
  const error = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(CloudProviderError);
  expect(String(error) + JSON.stringify(error)).not.toContain(TOKEN);
  return error as CloudProviderError;
}

describe("linode availability", () => {
  const types = { data: [
    { id: "g6-nanode-1", class: "nanode", vcpus: 1, memory: 1024, disk: 25600, price: { monthly: 5 } },
    { id: "g7-dedicated-4-2", class: "dedicated", vcpus: 2, memory: 4096, disk: 81920, price: { monthly: 36 } },
    { id: "g6-standard-1", class: "standard", vcpus: 1, memory: 2048, disk: 51200, price: { monthly: 12 } },
  ], page: 1, pages: 1 };
  const availability = { data: [
    { region: "id-cgk", plan: "g6-nanode-1", available: true }, { region: "sg-sin-2", plan: "g6-nanode-1", available: false },
    { region: "id-cgk", plan: "g7-dedicated-4-2", available: false },
  ], page: 1, pages: 1 };

  it("limits each plan to its open regions and drops plans open nowhere", async () => {
    const provider = createProvider("linode", TOKEN, async (url) => json(String(url).includes("/regions/availability") ? availability : types));
    expect((await provider.sizes()).map((size) => [size.slug, size.regions])).toEqual([["g6-nanode-1", ["id-cgk"]], ["g6-standard-1", []]]);
  });

  it("hides nothing when Linode does not report availability", async () => {
    const provider = createProvider("linode", TOKEN, async (url) => String(url).includes("/regions/availability") ? json({}, 500) : json(types));
    expect((await provider.sizes()).map((size) => size.slug)).toEqual(["g6-nanode-1", "g7-dedicated-4-2", "g6-standard-1"]);
  });

  it("reports a sold-out plan as unavailable, not as a permission problem", async () => {
    const body = { errors: [{ reason: "The Linode plan you chose is not currently available in the selected region. Please select another region or plan type, or contact Support for assistance." }] };
    const error = await failure(createProvider("linode", TOKEN, async () => json(body, 403)).createServer({ name: "ord-1-1", region: "id-cgk", size: "g7-dedicated-4-2", image: "i", rootPassword: PASSWORD }));
    expect([error.kind, error.uncertain]).toEqual(["unavailable", false]);
    expect(error.message).toContain("tidak tersedia di region");
  });
});

describe("linode disk boot", () => {
  it("switches the only boot profile to the disk's own MBR", async () => {
    const calls: { url: string; method: string; body: unknown }[] = [];
    const provider = createProvider("linode", TOKEN, async (url, init) => {
      calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) as unknown : null });
      return json(init?.method === "PUT" ? {} : { data: [{ id: 55 }], page: 1, pages: 1 });
    });
    await provider.useDiskBoot!("12");
    expect(calls.at(-1)).toMatchObject({ url: "https://api.linode.com/v4/linode/instances/12/configs/55", method: "PUT", body: { kernel: "linode/direct-disk", helpers: { network: false, distro: false } } });
  });

  it("refuses to guess when there are several boot profiles", async () => {
    const fetchImpl = vi.fn(async () => json({ data: [{ id: 1 }, { id: 2 }], page: 1, pages: 1 }));
    await failure(createProvider("linode", TOKEN, fetchImpl).useDiskBoot!("12"));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe.each([
  ["digitalocean", { droplet }],
  ["linode", instance],
] as [CloudProviderName, unknown][])("%s client", (name, serverBody) => {
  const create = { name: "ord-1-1", region: "sgp1", size: "s", image: "i", rootPassword: PASSWORD };

  it("reads a server with its public address", async () => {
    const provider = createProvider(name, TOKEN, async () => json(serverBody));
    expect(await provider.getServer("12")).toEqual({ id: "12", name: "ord-1-1", status: "running", ip: "203.0.113.5" });
  });

  it.each([[401, "invalid_token"], [403, "permission"], [429, "rate_limit"], [422, "validation"]] as const)("maps HTTP %i to %s, as a definite failure", async (status, kind) => {
    const error = await failure(createProvider(name, TOKEN, async () => json({ message: "no " + TOKEN }, status)).createServer(create));
    expect([error.kind, error.uncertain]).toEqual([kind, false]);
  });

  it("keeps the provider's reason for the admin, without the token or the password", async () => {
    const body = name === "linode"
      ? { errors: [{ field: "type", reason: "Account is not authorized for " + TOKEN }, { reason: "root_pass " + PASSWORD + " rejected" }] }
      : { id: "forbidden", message: "You are not authorized\nfor " + PASSWORD };
    const error = await failure(createProvider(name, TOKEN, async () => json(body, 403)).createServer(create));
    expect(error.kind).toBe("permission");
    expect(error.message).toContain("Izin API key tidak cukup");
    expect(error.message).not.toContain(PASSWORD);
    expect(error.message).not.toContain("\n");
    expect(error.detail).toBe(name === "linode" ? "type: Account is not authorized for ***; root_pass *** rejected" : "You are not authorized for ***");
  });

  it("adds nothing when the provider sends no readable reason", async () => {
    const error = await failure(createProvider(name, TOKEN, async () => new Response("<html>denied</html>", { status: 403 })).createServer(create));
    expect(error.message).toBe("Izin API key tidak cukup untuk aksi ini.");
  });

  it("recognises an exhausted server limit", async () => {
    const error = await failure(createProvider(name, TOKEN, async () => json({ message: "creating this would exceed your droplet limit" }, 422)).createServer(create));
    expect(error.kind).toBe("limit_reached");
  });

  it("marks a create as uncertain on 5xx, dropped connections and unreadable replies", async () => {
    const replies = [async () => json({}, 503), async () => { throw new Error("socket " + TOKEN); }, async () => new Response("<html>", { status: 200 }), async () => json({})];
    for (const reply of replies) expect((await failure(createProvider(name, TOKEN, reply).createServer(create))).uncertain).toBe(true);
  });

  it("treats a missing server as null on read and as done on delete", async () => {
    const provider = createProvider(name, TOKEN, async () => json({}, 404));
    expect(await provider.getServer("12")).toBeNull();
    await expect(provider.deleteServer("12")).resolves.toBeUndefined();
  });

  it("does not report a failed delete as done", async () => {
    await failure(createProvider(name, TOKEN, async () => json({}, 500)).deleteServer("12"));
  });

  it("sends each create exactly once", async () => {
    const fetchImpl = vi.fn(async () => json({}, 500));
    await failure(createProvider(name, TOKEN, fetchImpl).createServer(create));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("provider specifics", () => {
  it("follows DigitalOcean pagination without using provider URLs", async () => {
    const urls: string[] = [];
    const provider = createProvider("digitalocean", TOKEN, async (url) => {
      urls.push(url);
      return json(url.endsWith("&page=2") ? { droplets: [{ ...droplet, id: 13 }], links: {} } : { droplets: [droplet], links: { pages: { next: "https://evil.example" } } });
    });
    expect((await provider.listServers()).map((server) => server.id)).toEqual(["12", "13"]);
    expect(urls.every((url) => url.startsWith("https://api.digitalocean.com/v2/"))).toBe(true);
  });

  it("only matches an exact DigitalOcean server name", async () => {
    const provider = createProvider("digitalocean", TOKEN, async () => json({ droplets: [{ ...droplet, name: "ord-1-10" }] }));
    expect(await provider.findServerByName("ord-1-1")).toBeNull();
  });

  it("reads limits and pooled traffic", async () => {
    const digitalOcean = createProvider("digitalocean", TOKEN, async (url) => url.endsWith("/account")
      ? json({ account: { uuid: "u", droplet_limit: 25, status: "active", team: { uuid: "t", name: "Team" } } })
      : json({ current: { usage_gb: "412.5", quota_gb: "2000" } }));
    expect(await digitalOcean.account()).toEqual({ identity: "t", name: "Team", status: "active", serverLimit: 25 });
    expect(await digitalOcean.accountTraffic()).toEqual({ usedGb: 412.5, quotaGb: 2000 });
    const linode = createProvider("linode", TOKEN, async () => json({ used: 5, quota: 1000, billable: 0 }));
    expect(await linode.accountTraffic()).toEqual({ usedGb: 5, quotaGb: 1000 });
  });

  it("estimates DigitalOcean traffic and reads Linode traffic exactly", async () => {
    const since = new Date(0), until = new Date(60_000);
    const digitalOcean = createProvider("digitalocean", TOKEN, async () => json({ data: { result: [{ values: [[0, "8"], [60, "8"]] }] } }));
    expect(await digitalOcean.serverTraffic("12", since, until)).toEqual({ mode: "add", inBytes: 60_000_000, outBytes: 60_000_000, estimated: true });
    const linode = createProvider("linode", TOKEN, async () => json({ used: 22_956_600_198, quota: 2000 }));
    expect(await linode.serverTraffic("12", since, until)).toEqual({ mode: "replace", inBytes: 0, outBytes: 22_956_600_198, estimated: false });
  });
});
