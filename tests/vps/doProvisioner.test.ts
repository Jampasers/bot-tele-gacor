import { describe, expect, it, vi } from "vitest";
import { DigitalOceanClient, type DoDroplet } from "../../src/vps/digitalOcean.js";
import { provisionDoDroplet } from "../../src/vps/doProvisioner.js";
import { checkIndonesiaIpBlocked, resetIndonesiaNodesCache } from "../../src/vps/ipBlockCheck.js";

describe("checkIndonesiaIpBlocked", () => {
  it("flags IP immediately when matching blocked prefix", async () => {
    const result = await checkIndonesiaIpBlocked("128.199.10.20", {
      blockedPrefixes: ["128.199."],
    });
    expect(result.blocked).toBe(true);
  });

  it("detects blocked IP when all Indonesia probe nodes fail TCP connect", async () => {
    resetIndonesiaNodesCache();
    const mockFetch = vi.fn(async (url: string) => {
      if (url.includes("/nodes/hosts")) {
        return new Response(
          JSON.stringify({
            nodes: {
              "id1.node.check-host.net": { location: ["id", "Indonesia", "Jakarta"] },
              "id2.node.check-host.net": { location: ["id", "Indonesia", "Surabaya"] },
              "us1.node.check-host.net": { location: ["us", "USA", "NYC"] },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/check-tcp")) {
        return new Response(JSON.stringify({ ok: 1, request_id: "req-1" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          "id1.node.check-host.net": [{ error: "Connection timed out" }],
          "id2.node.check-host.net": [{ error: "Connection timed out" }],
        }),
        { status: 200 },
      );
    });

    const result = await checkIndonesiaIpBlocked("167.71.100.5", {
      fetch: mockFetch as unknown as typeof fetch,
      sleep: async () => undefined,
      maxPollAttempts: 2,
    });
    expect(result.blocked).toBe(true);
    expect(result.failedNodes).toHaveLength(2);
  });

  it("allows IP when an Indonesia node connects successfully", async () => {
    resetIndonesiaNodesCache();
    const mockFetch = vi.fn(async (url: string) => {
      if (url.includes("/nodes/hosts")) {
        return new Response(
          JSON.stringify({
            nodes: {
              "id1.node.check-host.net": { location: ["id", "Indonesia", "Jakarta"] },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/check-tcp")) {
        return new Response(JSON.stringify({ ok: 1, request_id: "req-2" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          "id1.node.check-host.net": [{ time: 0.04, address: "159.223.1.2" }],
        }),
        { status: 200 },
      );
    });

    const result = await checkIndonesiaIpBlocked("159.223.1.2", {
      fetch: mockFetch as unknown as typeof fetch,
      sleep: async () => undefined,
      maxPollAttempts: 2,
    });
    expect(result.blocked).toBe(false);
  });
});

describe("provisionDoDroplet", () => {
  it("destroys droplet with blocked Indonesia IP and recreates until clean IP", async () => {
    const deleted: number[] = [];
    let counter = 100;
    const droplets = new Map<number, DoDroplet>();

    const fakeClient = {
      createDroplet: vi.fn(async (input: { name: string }) => {
        counter += 1;
        const ip = counter === 101 ? "128.199.1.1" : "159.223.50.50";
        const d: DoDroplet = { id: counter, name: input.name, status: "active", locked: false, tags: [], publicIp: ip };
        droplets.set(counter, d);
        return d;
      }),
      getDroplet: vi.fn(async (id: number) => droplets.get(id)!),
      deleteDropletSafe: vi.fn(async (id: number) => {
        deleted.push(id);
        return true;
      }),
    } as unknown as DigitalOceanClient;

    const result = await provisionDoDroplet(
      fakeClient,
      {
        orderNumber: "VPS-DO-TEST1",
        region: "sgp1",
        size: "s-2vcpu-4gb",
        imageSlug: "ubuntu-24-04-x64",
        maxBlockedIpRetries: 3,
      },
      {},
      {
        generatePassword: () => "StrongPass123!@#XYZ",
        sleep: async () => undefined,
        verifySshReady: async () => true,
        checkIpBlocked: async (ip) => ({
          blocked: ip === "128.199.1.1",
          reason: ip === "128.199.1.1" ? "blocked" : "ok",
          checkedNodes: ["id1"],
          failedNodes: ip === "128.199.1.1" ? ["id1"] : [],
        }),
      },
    );

    expect(deleted).toEqual([101]);
    expect(result.dropletId).toBe(102);
    expect(result.publicIp).toBe("159.223.50.50");
    expect(result.attempts).toBe(2);
    expect(result.deletedDropletIds).toEqual([101]);
  });

  it("destroys droplet if SSH never becomes ready and throws", async () => {
    const deleted: number[] = [];
    const fakeClient = {
      createDroplet: vi.fn(async (input: { name: string }) => ({
        id: 501,
        name: input.name,
        status: "active",
        locked: false,
        tags: [],
        publicIp: "159.223.10.10",
      })),
      getDroplet: vi.fn(),
      deleteDropletSafe: vi.fn(async (id: number) => {
        deleted.push(id);
        return true;
      }),
    } as unknown as DigitalOceanClient;

    await expect(
      provisionDoDroplet(
        fakeClient,
        {
          orderNumber: "VPS-DO-FAIL1",
          region: "sgp1",
          size: "s-2vcpu-4gb",
          imageSlug: "ubuntu-24-04-x64",
          maxBlockedIpRetries: 1,
        },
        {},
        {
          generatePassword: () => "StrongPass123!@#XYZ",
          sleep: async () => undefined,
          verifySshReady: async () => false,
          sshReadyTimeoutMs: 1,
        },
      ),
    ).rejects.toThrow(/SSH root login/);

    expect(deleted).toEqual([501]);
  });
});
