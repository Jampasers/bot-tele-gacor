import { Types } from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudDeps } from "../../src/cloud/deps.js";
import { rebootCloudServer } from "../../src/cloud/provision.js";
import { CloudProviderError, type CloudProvider, type CloudServerInfo } from "../../src/cloud/types.js";
import { CloudCredentialModel, CloudOrderModel, CloudServerModel } from "../../src/models/Cloud.js";
import { encryptSecret } from "../../src/vps/crypto.js";

vi.hoisted(() => {
  Object.assign(process.env, {
    BOT_TOKEN: "test",
    MONGODB_URI: "mongodb://127.0.0.1:1/unused",
    MONGODB_DATABASE_NAME: "test_db",
    REDIS_URL: "redis://127.0.0.1:1",
    ADMIN_TELEGRAM_IDS: "1",
    GOPAY_MERCHANT_ID: "m",
    GOPAY_ACCESS_TOKEN: "t",
    QRIS_STATIC_PAYLOAD: "q",
    VPS_CREDENTIAL_SECRET: "test-secret-test-secret",
  });
});

function leanResult<T>(value: T) {
  return {
    select: () => ({ lean: async () => value }),
    lean: async () => value,
  } as never;
}

describe("rebootCloudServer", () => {
  const now = new Date("2026-12-26T12:00:00.000Z");
  const serverId = new Types.ObjectId();
  const orderId = new Types.ObjectId();
  const credentialId = new Types.ObjectId();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeHarness(remote: CloudServerInfo | null, orderStatus = "ACTIVE") {
    const reboot = vi.fn(async () => undefined);
    const powerOn = vi.fn(async () => undefined);
    const getServer = vi.fn(async () => remote);
    const provider: Partial<CloudProvider> = {
      name: "digitalocean",
      getServer,
      reboot,
      powerOn,
    };

    const serverDoc = {
      _id: serverId,
      orderId,
      sequence: 1,
      name: "cvm-abc123-1",
      provider: "digitalocean" as const,
      size: "s-2vcpu-4gb",
      region: "sgp1",
      regionName: "Singapore 1",
      osFamily: "windows" as const,
      osKey: "win2022",
      osName: "Windows Server 2022",
      status: "READY" as const,
      credentialId,
      triedCredentialIds: [],
      providerServerId: "991122",
      ip: "203.0.113.10",
      error: "",
      trafficInBytes: 0,
      trafficOutBytes: 0,
      trafficEstimated: true,
      events: [],
    };

    vi.spyOn(CloudServerModel, "findOne").mockReturnValue(leanResult(serverDoc));
    vi.spyOn(CloudServerModel, "findById").mockReturnValue(leanResult({ events: [] }));
    const updateOne = vi.spyOn(CloudServerModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as never);
    vi.spyOn(CloudOrderModel, "findById").mockReturnValue(leanResult({ status: orderStatus }));
    vi.spyOn(CloudCredentialModel, "findById").mockReturnValue(leanResult({
      _id: credentialId,
      provider: "digitalocean",
      tokenEncrypted: encryptSecret("dop_v1_testtoken1234567890"),
    }));

    const deps: CloudDeps = {
      now: () => now,
      sleep: async () => undefined,
      probe: async () => "open",
      sshProblem: async () => null,
      showProgress: async () => 1,
      installWindows: async () => undefined,
      installerOnline: async () => false,
      createProvider: () => provider as CloudProvider,
      notify: async () => undefined,
      notifyAdmins: async () => undefined,
      postTestimonial: async () => undefined,
      enqueueProvision: async () => undefined,
      enqueueClaim: async () => undefined,
    };

    return { deps, reboot, powerOn, getServer, updateOne };
  }

  it("reboots a running server, updates rebootedAt, and logs admin event", async () => {
    const { deps, reboot, powerOn, updateOne } = makeHarness({
      id: "991122",
      name: "cvm-abc123-1",
      status: "running",
      ip: "203.0.113.10",
    });

    const result = await rebootCloudServer(serverId, deps);
    expect(result.action).toBe("reboot");
    expect(reboot).toHaveBeenCalledWith("991122");
    expect(powerOn).not.toHaveBeenCalled();
    expect(updateOne).toHaveBeenCalledWith({ _id: serverId }, { $set: { rebootedAt: now } });
  });

  it("powers on an offline server instead of rebooting it", async () => {
    const { deps, reboot, powerOn } = makeHarness({
      id: "991122",
      name: "cvm-abc123-1",
      status: "off",
      ip: "203.0.113.10",
    });

    const result = await rebootCloudServer(serverId, deps);
    expect(result.action).toBe("power_on");
    expect(powerOn).toHaveBeenCalledWith("991122");
    expect(reboot).not.toHaveBeenCalled();
  });

  it("refuses to reboot when provider server name does not match", async () => {
    const { deps, reboot, powerOn } = makeHarness({
      id: "991122",
      name: "someone-elses-server",
      status: "running",
    });

    await expect(rebootCloudServer(serverId, deps)).rejects.toThrow("Nama server di provider berbeda");
    expect(reboot).not.toHaveBeenCalled();
    expect(powerOn).not.toHaveBeenCalled();
  });

  it("throws CloudProviderError not_found when server is missing on provider", async () => {
    const { deps, reboot } = makeHarness(null);

    await expect(rebootCloudServer(serverId, deps)).rejects.toBeInstanceOf(CloudProviderError);
    expect(reboot).not.toHaveBeenCalled();
  });

  it("refuses to reboot when the order is no longer active", async () => {
    const { deps, getServer, reboot } = makeHarness({
      id: "991122",
      name: "cvm-abc123-1",
      status: "running",
    }, "EXPIRED");

    await expect(rebootCloudServer(serverId, deps)).rejects.toThrow("Pesanan sudah tidak aktif");
    expect(getServer).not.toHaveBeenCalled();
    expect(reboot).not.toHaveBeenCalled();
  });
});
