import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Needs a disposable replica set: MONGODB_TEST_URI=mongodb://127.0.0.1:27099/?replicaSet=rs0
const uri = process.env.MONGODB_TEST_URI;
vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });

vi.hoisted(() => {
  Object.assign(process.env, {
    BOT_TOKEN: "test", MONGODB_URI: "mongodb://127.0.0.1:1/unused", REDIS_URL: "redis://127.0.0.1:1", ADMIN_TELEGRAM_IDS: "1",
    GOPAY_MERCHANT_ID: "m", GOPAY_ACCESS_TOKEN: "t", QRIS_STATIC_PAYLOAD: "q", VPS_CREDENTIAL_SECRET: "test-secret-test-secret",
  });
});

import { destroyServer, sweepCloud } from "../../src/cloud/cleanup.js";
import { addCredential, deleteCredential, reserveSlot } from "../../src/cloud/credentials.js";
import type { CloudDeps } from "../../src/cloud/deps.js";
import { monitorAccounts, sampleTraffic } from "../../src/cloud/monitor.js";
import { applyCloudSettlement, cancelUnpaidCloudOrder, createBalanceOrder, createQrisOrder, refundCloudOrder, terminateCloudOrder, type CloudDraft } from "../../src/cloud/orders.js";
import { provisionServer, retryReviewedServer } from "../../src/cloud/provision.js";
import type { Reachability } from "../../src/cloud/rules.js";
import { CloudProviderError, type CloudAccountStatus, type CloudProvider, type CloudServerInfo } from "../../src/cloud/types.js";
import { acceptReplacement, openClaim, resolveClaimByAdmin, runClaim } from "../../src/cloud/warranty.js";
import { PaymentModel, UserModel, WalletLedgerModel } from "../../src/database/models/index.js";
import { CloudClaimModel, CloudCredentialModel, CloudOrderModel, CloudPlanModel, CloudServerModel, CloudWarrantyModel, type CloudOsChoice, type CloudPlanRecord, type CloudWarrantyRecord } from "../../src/models/Cloud.js";

const DAY = 86_400_000;
const LINUX: CloudOsChoice = { osFamily: "linux", osKey: "ubuntu24", osName: "Ubuntu 24.04" };
const WINDOWS: CloudOsChoice = { osFamily: "windows", osKey: "windows", osName: "Windows 10", imageId: new mongoose.Types.ObjectId() };

class FakeCloud {
  servers = new Map<string, CloudServerInfo>();
  limit = 10;
  status: CloudAccountStatus = "active";
  createMode: "ok" | "lost_reply" | "lost_request" | "reject" | "no_boot" = "ok";
  creates = 0; reboots = 0; powerOns = 0; failDelete = false; failReads = false;
  private nextId = 100;
  /** Set to behave like Linode, which needs its boot setting changed for Windows. */
  hostBoot = false; events: string[] = [];
  constructor(readonly identity: string) {}
  client(): CloudProvider {
    const read = <T>(value: T): T => { if (this.failReads) throw new CloudProviderError("network"); return value; };
    return {
      name: "digitalocean",
      ...(this.hostBoot ? { useDiskBoot: async () => { this.events.push("disk-boot"); } } : {}),
      account: async () => read({ identity: this.identity, name: this.identity, status: this.status, serverLimit: this.limit }),
      sizes: async () => [], regions: async () => [],
      listServers: async () => read([...this.servers.values()]),
      findServerByName: async (name) => read([...this.servers.values()].find((server) => server.name === name) ?? null),
      getServer: async (id) => read(this.servers.get(id) ?? null),
      createServer: async (input) => {
        this.creates += 1;
        if (this.createMode === "reject") throw new CloudProviderError("validation", false, 422);
        if (this.createMode === "lost_request") throw new CloudProviderError("timeout", true);
        const id = String(this.nextId++);
        const info: CloudServerInfo = { id, name: input.name, status: this.createMode === "no_boot" ? "pending" : "running", ip: "203.0.113." + (Number(id) - 99) };
        this.servers.set(id, info);
        if (this.createMode === "lost_reply") throw new CloudProviderError("timeout", true);
        return info;
      },
      powerOn: async (id) => { this.powerOns += 1; this.events.push("power-on"); this.servers.get(id)!.status = "running"; },
      reboot: async () => { this.reboots += 1; },
      deleteServer: async (id) => { if (this.failDelete) throw new CloudProviderError("api", true); this.servers.delete(id); },
      accountTraffic: async () => ({ usedGb: 900, quotaGb: 1000 }),
      serverTraffic: async () => ({ mode: "add", inBytes: 10, outBytes: 20, estimated: true }),
    };
  }
}

let clock = Date.parse("2026-12-01T00:00:00Z");
let clouds: Record<string, FakeCloud>;
let access: Reachability;
let messages: string[];
let adminMessages: string[];
let progress: { messageId: number | null; html: string }[];
let posts: string[];
let installs: number;
let failInstall: boolean;
let plan: CloudPlanRecord;
let warranty: CloudWarrantyRecord;

const deps: CloudDeps = {
  now: () => new Date(clock),
  sleep: async (ms) => { clock += ms; },
  createProvider: (_name, token) => clouds[token]!.client(),
  probe: async () => access,
  installerOnline: async () => true,
  sshProblem: async () => null,
  showProgress: async (_id, messageId, html) => { progress.push({ messageId, html }); return messageId ?? 900; },
  installWindows: async (job) => { installs += 1; if (failInstall) throw new Error("boom"); job.onStep("installer_prepare"); await job.onReboot(); job.onStep("waiting_boot"); job.onStep("windows_first_boot"); },
  notify: async (_id, html) => { messages.push(html); },
  postTestimonial: async (order) => { posts.push(order.orderNumber); },
  notifyAdmins: async (html) => { adminMessages.push(html); },
  enqueueProvision: async () => undefined,
  enqueueClaim: async () => undefined,
};

const balance = async (): Promise<number> => (await UserModel.findOne({ telegramId: "77" }).lean())!.balance;
const draft = (over: Partial<CloudDraft> = {}): CloudDraft => ({ telegramId: "77", idempotencyKey: "k" + Math.random(), plan, days: 30, region: "sgp1", os: LINUX, warranty, ...over });
async function buy(over: Partial<CloudDraft> = {}): Promise<{ orderId: string; serverId: string }> {
  const result = await createBalanceOrder(draft(over));
  if (!result.ok) throw new Error(result.reason);
  return { orderId: String(result.order._id), serverId: result.serverId };
}
async function buyReady(over: Partial<CloudDraft> = {}): Promise<{ orderId: string; serverId: string }> {
  const bought = await buy(over);
  await provisionServer(bought.serverId, deps);
  expect((await CloudOrderModel.findById(bought.orderId).lean())!.status).toBe("ACTIVE");
  return bought;
}
async function claimFor(orderId: string): Promise<string> {
  const opened = await openClaim(orderId, "77", deps);
  if (!opened.ok) throw new Error(opened.reason);
  return opened.claimId;
}

describe.skipIf(!uri)("cloud VPS lifecycle on MongoDB", () => {
  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: "cloud_test_" + process.pid });
    await Promise.all([UserModel, PaymentModel, WalletLedgerModel, CloudCredentialModel, CloudOrderModel, CloudServerModel, CloudClaimModel, CloudPlanModel].map((model) => model.init()));
  }, 180_000);
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  beforeEach(async () => {
    for (const model of [UserModel, PaymentModel, WalletLedgerModel, CloudCredentialModel, CloudOrderModel, CloudServerModel, CloudClaimModel, CloudPlanModel, CloudWarrantyModel]) await model.deleteMany({});
    clock = Date.parse("2026-12-01T00:00:00Z");
    clouds = { main: new FakeCloud("main") };
    access = "open"; messages = []; adminMessages = []; progress = []; posts = []; installs = 0; failInstall = false;
    await UserModel.create({ telegramId: "77", firstName: "Budi", balance: 500_000 });
    plan = (await CloudPlanModel.create({
      provider: "digitalocean", size: "s-2vcpu-4gb", vcpus: 2, memoryMb: 4096, diskGb: 80, monthlyUsd: 24, regions: [{ slug: "sgp1", name: "Singapore" }, { slug: "nyc1", name: "New York" }],
      prices: [{ days: 30, price: 150_000 }, { days: 1, price: 10_000 }], windowsFee: 20_000, isActive: true,
    })).toObject();
    warranty = (await CloudWarrantyModel.create({ name: "Garansi 7 Hari", days: 7, maxClaims: 1, fee: 0 })).toObject();
    await addCredential(deps, { provider: "digitalocean", label: "Main", token: "main" });
  });

  describe("payment", () => {
    it("charges once when the pay button is pressed twice at the same moment", async () => {
      const same = draft();
      const results = await Promise.all([createBalanceOrder(same), createBalanceOrder(same)]);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(await balance()).toBe(350_000);
      expect(await CloudServerModel.countDocuments()).toBe(1);
    });

    it("leaves nothing behind when the balance is too low", async () => {
      await UserModel.updateOne({ telegramId: "77" }, { $set: { balance: 149_999 } });
      expect(await createBalanceOrder(draft())).toEqual({ ok: false, reason: "insufficient_balance" });
      expect([await balance(), await CloudOrderModel.countDocuments(), await CloudServerModel.countDocuments(), await WalletLedgerModel.countDocuments()]).toEqual([149_999, 0, 0, 0]);
    });

    it("adds the Windows fee", async () => {
      await buy({ os: WINDOWS });
      expect(await balance()).toBe(330_000);
    });

    it("refunds exactly once under concurrency", async () => {
      const { orderId } = await buy();
      await Promise.all([refundCloudOrder(orderId, "a"), refundCloudOrder(orderId, "b"), refundCloudOrder(orderId, "c")]);
      expect(await balance()).toBe(500_000);
      expect(await WalletLedgerModel.countDocuments({ kind: "CLOUD_REFUND" })).toBe(1);
    });

    const gateway = { getActiveMerchantId: async () => "m", createInvoice: async () => ({ payload: "p", imageDataUri: "data:,x", expiresAt: new Date(Date.now() + 900_000) }) };

    it("settles a QRIS payment once and credits the unique code", async () => {
      const result = await createQrisOrder(draft(), gateway);
      if (!result.ok) throw new Error(result.reason);
      const settle = () => applyCloudSettlement({ paymentId: result.paymentId, transactionId: "tx", settlement: { transactionId: "tx", merchantId: "m", amount: result.amount, status: "SETTLEMENT", paidAt: Date.now() } });
      const ids = await Promise.all([settle(), settle()]);
      expect(ids.filter(Boolean)).toHaveLength(1);
      expect(await balance()).toBe(500_000 + result.amount - 150_000);
      expect(await CloudServerModel.countDocuments()).toBe(1);
    });

    it("refunds a QRIS buyer to balance when slots ran out meanwhile", async () => {
      const result = await createQrisOrder(draft(), gateway);
      if (!result.ok) throw new Error(result.reason);
      clouds.main!.limit = 0;
      const serverId = await applyCloudSettlement({ paymentId: result.paymentId, transactionId: "tx", settlement: { transactionId: "tx", merchantId: "m", amount: result.amount, status: "SETTLEMENT", paidAt: Date.now() } });
      await provisionServer(serverId!, deps);
      expect(clouds.main!.creates).toBe(0);
      expect(await balance()).toBe(500_000 + result.amount);
    });

    it("does not let another user cancel an invoice", async () => {
      const result = await createQrisOrder(draft(), gateway);
      if (!result.ok) throw new Error(result.reason);
      expect(await cancelUnpaidCloudOrder(result.paymentId, "CANCELLED", "999")).toBe(false);
      expect(await cancelUnpaidCloudOrder(result.paymentId, "CANCELLED", "77")).toBe(true);
    });
  });

  describe("provisioning", () => {
    it("starts the active period when the server is ready and sends credentials", async () => {
      const { orderId } = await buyReady();
      const order = (await CloudOrderModel.findById(orderId).lean())!;
      expect(order.readyAt!.getTime()).toBe(clock);
      expect(order.expiresAt!.getTime()).toBe(clock + 30 * DAY);
      expect(order.warrantyUntil!.getTime()).toBe(clock + 7 * DAY);
      expect(messages.at(-1)).toContain("Password");
    });

    it("adopts the server when the create reply was lost, without creating another", async () => {
      clouds.main!.createMode = "lost_reply";
      await buyReady();
      expect([clouds.main!.creates, clouds.main!.servers.size]).toEqual([1, 1]);
    });

    it("creates one server when the same job runs three times at once", async () => {
      const { orderId, serverId } = await buy();
      await Promise.all([provisionServer(serverId, deps), provisionServer(serverId, deps), provisionServer(serverId, deps)]);
      expect([clouds.main!.creates, clouds.main!.servers.size]).toEqual([1, 1]);
      expect((await CloudOrderModel.findById(orderId).lean())!.status).toBe("ACTIVE");
      expect(messages.filter((text) => text.includes("VPS SIAP"))).toHaveLength(1);
    });

    it("asks the admin instead of creating again when the outcome stays unknown", async () => {
      clouds.main!.createMode = "lost_request";
      const { orderId, serverId } = await buy();
      await provisionServer(serverId, deps);
      expect(clouds.main!.creates).toBe(1);
      expect((await CloudOrderModel.findById(orderId).lean())!.status).toBe("REVIEW");
      expect(await balance()).toBe(350_000);
      clouds.main!.createMode = "ok";
      expect(await retryReviewedServer(serverId, deps)).toBe(true);
      await provisionServer(serverId, deps);
      expect((await CloudOrderModel.findById(orderId).lean())!.status).toBe("ACTIVE");
    });

    it("falls over to the next account, then refunds when all reject", async () => {
      clouds.second = new FakeCloud("second");
      await addCredential(deps, { provider: "digitalocean", label: "Second", token: "second" });
      clouds.main!.createMode = "reject";
      await buyReady();
      expect([clouds.main!.servers.size, clouds.second.servers.size]).toEqual([0, 1]);
      clouds.second.createMode = "reject";
      const before = await balance();
      const { serverId } = await buy();
      await provisionServer(serverId, deps);
      expect(await balance()).toBe(before);
      await sweepCloud(deps);
      expect((await CloudCredentialModel.find().lean()).flatMap((item) => item.reservations)).toHaveLength(1);
    });

    it("refunds and deletes a server that never boots", async () => {
      clouds.main!.createMode = "no_boot";
      const { serverId } = await buy();
      await provisionServer(serverId, deps);
      expect(await balance()).toBe(500_000);
      await sweepCloud(deps);
      expect(clouds.main!.servers.size).toBe(0);
      expect((await CloudServerModel.findById(serverId).lean())!.status).toBe("DELETED");
    });

    it("shows the buyer each stage in one message that ends as finished", async () => {
      const { serverId } = await buy({ os: WINDOWS });
      await provisionServer(serverId, deps);
      expect(progress.filter((item) => item.messageId === null)).toHaveLength(1);
      expect(progress.slice(1).every((item) => item.messageId === 900)).toBe(true);
      expect(progress.at(-1)!.html).toContain("Selesai");
      expect(progress.at(-1)!.html).not.toMatch(/⏳|▫️/);
      const events = (await CloudServerModel.findById(serverId).lean())!.events!.map((event) => event.text);
      expect(events).toEqual(["Membuat server", expect.stringContaining("Server dibuat"), "Menunggu server bisa diakses", "Menyiapkan instalasi Windows", "Menulis Windows ke disk", "Menyalakan Windows pertama kali", "Siap dipakai"]);
    });

    describe("when the server cannot be reached", () => {
      const original = { ...deps };
      const TIMEOUT = { text: "Port 22 tidak merespons", noAnswer: true }, REFUSED = { text: "ECONNREFUSED", noAnswer: false };
      let maxAlive: number;
      beforeEach(() => {
        maxAlive = 0;
        access = "closed";
        deps.enqueueProvision = async (id) => { await provisionServer(id, deps); };
        // Stands in for the once-a-minute sweep running next to provisioning.
        deps.sleep = async (ms) => {
          clock += ms;
          maxAlive = Math.max(maxAlive, clouds.main!.servers.size);
          for (const old of await CloudServerModel.find({ status: "DELETING" }).lean()) await destroyServer(String(old._id), deps);
        };
      });
      afterEach(() => { Object.assign(deps, original); });
      const onlyWorks = (ip: string) => { deps.sshProblem = async (current) => current === ip ? null : TIMEOUT; };

      it("deletes it, creates a new one and charges once", async () => {
        onlyWorks("203.0.113.2");
        const { orderId, serverId } = await buy();
        await provisionServer(serverId, deps);
        await sweepCloud(deps);
        const order = (await CloudOrderModel.findById(orderId).lean())!;
        const current = (await CloudServerModel.findById(order.currentServerId).lean())!;
        expect([order.status, current.ip, current.sequence, clouds.main!.creates]).toEqual(["ACTIVE", "203.0.113.2", 2, 2]);
        expect([...clouds.main!.servers.values()].map((server) => server.name)).toEqual([current.name]);
        expect((await CloudServerModel.findById(serverId).lean())!.status).toBe("DELETED");
        expect(await balance()).toBe(350_000);
        expect(progress.filter((item) => item.messageId === null)).toHaveLength(1);
        expect(progress.at(-1)!.html).toContain("percobaan ke-2");
        expect((await CloudCredentialModel.findOne().lean())!.reservations).toEqual([current.name]);
      });

      const script = (answers: (typeof TIMEOUT | null)[]) => { deps.sshProblem = async () => answers.length > 1 ? answers.shift()! : answers[0]!; };
      const times = <T>(count: number, value: T): T[] => Array.from({ length: count }, () => value);

      it("keeps waiting while the connection is refused, and after a few timeouts during boot", async () => {
        script([...times(5, TIMEOUT), ...times(40, REFUSED), ...times(5, TIMEOUT), null]);
        const { orderId, serverId } = await buy();
        await provisionServer(serverId, deps);
        expect([(await CloudOrderModel.findById(orderId).lean())!.status, clouds.main!.creates]).toEqual(["ACTIVE", 1]);
      });

      it("replaces it within two minutes once refused connections turn into timeouts", async () => {
        script([REFUSED, ...times(6, TIMEOUT), null]);
        const started = clock;
        const { orderId, serverId } = await buy();
        await provisionServer(serverId, deps);
        expect([(await CloudOrderModel.findById(orderId).lean())!.status, clouds.main!.creates]).toEqual(["ACTIVE", 2]);
        expect(clock - started).toBeLessThan(2 * 60_000);
      });

      it("waits for the old slot when the account has room for one server only", async () => {
        clouds.main!.limit = 1;
        onlyWorks("203.0.113.2");
        const { orderId, serverId } = await buy();
        await provisionServer(serverId, deps);
        expect((await CloudOrderModel.findById(orderId).lean())!.status).toBe("ACTIVE");
        expect(maxAlive).toBe(1);
      });

      it("refunds instead of waiting forever when the old server cannot be deleted", async () => {
        clouds.main!.limit = 1;
        clouds.main!.failDelete = true;
        onlyWorks("203.0.113.2");
        const { serverId } = await buy();
        await provisionServer(serverId, deps);
        expect([await balance(), clouds.main!.creates]).toEqual([500_000, 1]);
      });

      it("does not create more servers while the bot itself is offline", async () => {
        access = "bot_offline";
        onlyWorks("none");
        const { serverId } = await buy();
        await provisionServer(serverId, deps);
        expect([await balance(), clouds.main!.creates]).toEqual([500_000, 1]);
      });

      it("creates no new server when the order is refunded at that moment", async () => {
        onlyWorks("none");
        const { orderId, serverId } = await buy();
        deps.probe = async () => { await refundCloudOrder(orderId, "dibatalkan admin"); return "closed"; };
        await provisionServer(serverId, deps);
        expect([await balance(), clouds.main!.creates, await CloudServerModel.countDocuments()]).toEqual([500_000, 1, 1]);
      });

      it("keeps the claim on the newest server during a warranty replacement", async () => {
        deps.sshProblem = async () => null;
        const { orderId } = await buy().then(async (bought) => { await provisionServer(bought.serverId, deps); return bought; });
        const claimId = await claimFor(orderId);
        await runClaim(claimId, deps);
        onlyWorks("203.0.113.3");
        expect(await acceptReplacement(claimId, "77", { ...LINUX, region: "sgp1", regionName: "Singapore" }, deps)).toBe(true);
        await sweepCloud(deps);
        const order = (await CloudOrderModel.findById(orderId).lean())!;
        const claim = (await CloudClaimModel.findById(claimId).lean())!;
        expect(posts).toHaveLength(1);
        expect([order.replacements, claim.status, String(claim.newServerId)]).toEqual([1, "REPLACED", String(order.currentServerId)]);
        expect([...clouds.main!.servers.values()].map((server) => server.ip)).toEqual(["203.0.113.3"]);
      });

      it("stops after three servers, refunds once and leaves none behind", async () => {
        onlyWorks("none");
        const { serverId } = await buy();
        await provisionServer(serverId, deps);
        await sweepCloud(deps);
        expect([await balance(), clouds.main!.creates, clouds.main!.servers.size]).toEqual([500_000, 3, 0]);
        expect(await WalletLedgerModel.countDocuments({ kind: "CLOUD_REFUND" })).toBe(1);
        expect(adminMessages.at(-1)).toContain("sudah 3 server dicoba");
      });
    });

    it("tells the admin why a server without a working login failed, logs the problem once, and refunds", async () => {
      const sshProblem = deps.sshProblem;
      deps.sshProblem = async () => ({ text: "Port 22 <tidak> merespons", noAnswer: false });
      const { serverId } = await buy();
      await provisionServer(serverId, deps);
      deps.sshProblem = sshProblem;
      const server = (await CloudServerModel.findById(serverId).lean())!;
      expect(server.events!.filter((event) => event.text.startsWith("Port 22"))).toHaveLength(1);
      expect(server.ip).toBe("203.0.113.1");
      expect(adminMessages.at(-1)).toContain("Port 22 &lt;tidak&gt; merespons");
      expect(progress.some((item) => /Menunggu server bisa diakses<\/b> \(\d+ menit\)/.test(item.html))).toBe(true);
      expect(progress.at(-1)!.html).toContain("Gagal di tahap ini");
      expect(await balance()).toBe(500_000);
    });

    it("finishes the server even when Telegram rejects every progress update", async () => {
      const showProgress = deps.showProgress;
      deps.showProgress = async () => { throw new Error("blocked"); };
      await buyReady();
      deps.showProgress = showProgress;
    });

    it("posts one testimonial per delivered purchase, none for a failed one, and survives a failing channel", async () => {
      const { orderId } = await buyReady();
      expect(posts).toEqual([(await CloudOrderModel.findById(orderId).lean())!.orderNumber]);
      failInstall = true;
      const failed = await buy({ os: WINDOWS });
      await provisionServer(failed.serverId, deps);
      expect(posts).toHaveLength(1);
      const postTestimonial = deps.postTestimonial;
      deps.postTestimonial = async () => { throw new Error("channel gone"); };
      await buyReady();
      deps.postTestimonial = postTestimonial;
    });

    it("installs Windows once and only waits for RDP after a restart", async () => {
      access = "closed";
      const { orderId, serverId } = await buy({ os: WINDOWS });
      const sleep = deps.sleep;
      deps.sleep = async () => { throw new Error("process killed"); };
      await expect(provisionServer(serverId, deps)).rejects.toThrow("process killed");
      deps.sleep = sleep;
      access = "open";
      await provisionServer(serverId, deps);
      expect(installs).toBe(1);
      expect((await CloudOrderModel.findById(orderId).lean())!.status).toBe("ACTIVE");
    });

    it("switches Linode to disk boot only once the installer is up, then powers it on", async () => {
      const cloud = clouds.main!;
      cloud.hostBoot = true;
      access = "closed";
      const online = deps.installerOnline, sleep = deps.sleep;
      let rounds = 0;
      deps.installerOnline = async () => rounds >= 2;
      deps.sleep = async (ms) => {
        clock += ms;
        rounds += 1;
        if (rounds <= 2) expect(cloud.events).toEqual([]);
        if (rounds === 4) [...cloud.servers.values()][0]!.status = "off";
        if (cloud.powerOns) access = "open";
      };
      const { orderId, serverId } = await buy({ os: WINDOWS });
      await provisionServer(serverId, deps);
      deps.installerOnline = online;
      deps.sleep = sleep;
      expect(cloud.events).toEqual(["disk-boot", "power-on"]);
      expect((await CloudOrderModel.findById(orderId).lean())!.status).toBe("ACTIVE");
    });

    it("refunds when the Windows install fails", async () => {
      failInstall = true;
      const { serverId } = await buy({ os: WINDOWS });
      await provisionServer(serverId, deps);
      expect(await balance()).toBe(500_000);
    });

    it("never hands the last slot to two servers", async () => {
      clouds.main!.limit = 3;
      clouds.main!.servers.set("1", { id: "1", name: "owner-private", status: "running" });
      const results = await Promise.all(["a", "b", "c", "d", "e"].map((name) => reserveSlot(deps, "digitalocean", name)));
      expect(results.filter(Boolean)).toHaveLength(2);
    });

    it("skips a locked account and refuses to delete a key that still has servers", async () => {
      await buyReady();
      const credential = (await CloudCredentialModel.findOne().lean())!;
      expect(await deleteCredential(credential._id)).toBe(false);
      clouds.main!.status = "locked";
      expect(await reserveSlot(deps, "digitalocean", "x")).toBeNull();
    });
  });

  describe("expiry and deletion", () => {
    it("deletes the server at expiry, wipes passwords and never touches other servers", async () => {
      const { orderId, serverId } = await buyReady();
      clouds.main!.servers.set("1", { id: "1", name: "owner-private", status: "running" });
      clock += 30 * DAY - 1000;
      await sweepCloud(deps);
      expect((await CloudOrderModel.findById(orderId).lean())!.status).toBe("ACTIVE");
      clock += 1000;
      await sweepCloud(deps);
      expect([...clouds.main!.servers.keys()]).toEqual(["1"]);
      expect((await CloudOrderModel.findById(orderId).lean())!.status).toBe("EXPIRED");
      expect((await CloudServerModel.findById(serverId).select("+rootPasswordEncrypted").lean())!.rootPasswordEncrypted).toBeUndefined();
      expect((await CloudCredentialModel.findOne().lean())!.reservations).toEqual([]);
    });

    it("terminates without a refund, and cannot be refunded afterwards", async () => {
      const { orderId, serverId } = await buyReady();
      const claimId = await claimFor(orderId);
      const ended = await Promise.all([terminateCloudOrder(orderId, "TOS"), terminateCloudOrder(orderId, "TOS")]);
      expect(ended.filter(Boolean)).toHaveLength(1);
      expect(await refundCloudOrder(orderId, "late")).toBeNull();
      await sweepCloud(deps);
      expect([await balance(), clouds.main!.servers.size]).toEqual([350_000, 0]);
      expect((await CloudServerModel.findById(serverId).lean())!.status).toBe("DELETED");
      expect((await CloudOrderModel.findById(orderId).lean())!).toMatchObject({ status: "EXPIRED", failureReason: "TOS" });
      expect((await CloudClaimModel.findById(claimId).lean())!.status).toBe("CLOSED");
    });

    it("stops a server that is still being prepared when the order is terminated", async () => {
      const { orderId, serverId } = await buy();
      await terminateCloudOrder(orderId, "TOS");
      await provisionServer(serverId, deps);
      await sweepCloud(deps);
      expect([await balance(), clouds.main!.creates, (await CloudOrderModel.findById(orderId).lean())!.status]).toEqual([350_000, 0, "EXPIRED"]);
    });

    it("sends one reminder per threshold", async () => {
      await buyReady();
      messages = [];
      clock += 27.5 * DAY;
      await sweepCloud(deps);
      await sweepCloud(deps);
      expect(messages).toHaveLength(1);
    });

    it("refuses to delete a server whose name does not match", async () => {
      const { serverId } = await buyReady();
      [...clouds.main!.servers.values()][0]!.name = "renamed-by-owner";
      await CloudServerModel.updateOne({ _id: serverId }, { $set: { status: "DELETING" } });
      expect(await destroyServer(serverId, deps)).toBe(false);
      expect(clouds.main!.servers.size).toBe(1);
      expect(adminMessages.at(-1)).toContain("tidak dihapus");
    });

    it("keeps retrying a failed deletion and alerts the admin once", async () => {
      const { orderId } = await buyReady();
      clouds.main!.failDelete = true;
      clock += 30 * DAY;
      await sweepCloud(deps);
      await sweepCloud(deps);
      expect(adminMessages).toHaveLength(1);
      expect((await CloudOrderModel.findById(orderId).lean())!.status).toBe("DELETING");
      clouds.main!.failDelete = false;
      await sweepCloud(deps);
      expect((await CloudOrderModel.findById(orderId).lean())!.status).toBe("EXPIRED");
    });

    it("finds and deletes a server whose create reply was lost after a refund", async () => {
      clouds.main!.createMode = "lost_reply";
      clouds.main!.failReads = false;
      const { orderId, serverId } = await buy();
      const sleep = deps.sleep;
      const original = clouds.main!.client.bind(clouds.main!);
      clouds.main!.client = () => ({ ...original(), findServerByName: async () => { throw new CloudProviderError("network"); } });
      deps.sleep = async () => { throw new Error("process killed"); };
      await expect(provisionServer(serverId, deps)).rejects.toThrow("process killed");
      deps.sleep = sleep;
      clouds.main!.client = original;
      await refundCloudOrder(orderId, "dibatalkan admin");
      await sweepCloud(deps);
      expect(clouds.main!.servers.size).toBe(0);
    });
  });

  describe("warranty", () => {
    it("rejects a claim while the server answers, without using up the quota", async () => {
      const { orderId } = await buyReady();
      const claimId = await claimFor(orderId);
      await runClaim(claimId, deps);
      expect((await CloudClaimModel.findById(claimId).lean())!.status).toBe("REJECTED");
      expect((await CloudOrderModel.findById(orderId).lean())!.replacements).toBe(0);
    });

    it("allows one running claim and only for the owner", async () => {
      const { orderId } = await buyReady();
      expect((await openClaim(orderId, "999", deps)).ok).toBe(false);
      const results = await Promise.all([openClaim(orderId, "77", deps), openClaim(orderId, "77", deps)]);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
    });

    it("closes the claim when powering the server on fixes it", async () => {
      const { orderId } = await buyReady();
      [...clouds.main!.servers.values()][0]!.status = "off";
      access = "closed";
      const claimId = await claimFor(orderId);
      const sleep = deps.sleep;
      deps.sleep = async (ms) => { clock += ms; if (clouds.main!.powerOns) access = "open"; };
      await runClaim(claimId, deps);
      deps.sleep = sleep;
      expect((await CloudClaimModel.findById(claimId).lean())!.status).toBe("RECOVERED");
      expect([clouds.main!.powerOns, clouds.main!.reboots]).toEqual([1, 0]);
    });

    it("never offers a new VPS because the bot itself is offline", async () => {
      const { orderId } = await buyReady();
      access = "bot_offline";
      const claimId = await claimFor(orderId);
      await runClaim(claimId, deps);
      expect((await CloudClaimModel.findById(claimId).lean())!.status).toBe("NEEDS_ADMIN");
      expect(clouds.main!.reboots).toBe(0);
    });

    it("replaces on day 3 of 30 and keeps the original end date, then blocks further claims", async () => {
      const { orderId, serverId } = await buyReady();
      const original = (await CloudOrderModel.findById(orderId).lean())!;
      clock += 3 * DAY;
      access = "closed";
      const claimId = await claimFor(orderId);
      await runClaim(claimId, deps);
      expect(clouds.main!.reboots).toBe(1);
      const choice = { ...LINUX, region: "nyc1", regionName: "New York" };
      const accepted = await Promise.all([acceptReplacement(claimId, "77", choice, deps), acceptReplacement(claimId, "77", choice, deps)]);
      expect(accepted.filter(Boolean)).toHaveLength(1);
      const replacement = (await CloudServerModel.findOne({ sequence: 2 }).lean())!;
      expect((await CloudServerModel.findById(serverId).lean())!.status).toBe("READY");
      await provisionServer(String(replacement._id), deps);
      const order = (await CloudOrderModel.findById(orderId).lean())!;
      expect(order.expiresAt).toEqual(original.expiresAt);
      expect(order.warrantyUntil).toEqual(original.warrantyUntil);
      expect([order.replacements, String(order.currentServerId)]).toEqual([1, String(replacement._id)]);
      await sweepCloud(deps);
      expect([...clouds.main!.servers.values()].map((server) => server.name)).toEqual([replacement.name]);
      clock += DAY;
      expect((await openClaim(orderId, "77", deps)).ok).toBe(false);
    });

    it("keeps the claim open for the admin when the replacement fails, with the old server intact", async () => {
      const { orderId, serverId } = await buyReady();
      access = "closed";
      const claimId = await claimFor(orderId);
      await runClaim(claimId, deps);
      clouds.main!.createMode = "reject";
      await acceptReplacement(claimId, "77", { ...LINUX, region: "sgp1", regionName: "Singapore" }, deps);
      await provisionServer(String((await CloudServerModel.findOne({ sequence: 2 }).lean())!._id), deps);
      expect((await CloudClaimModel.findById(claimId).lean())!.status).toBe("NEEDS_ADMIN");
      expect((await CloudServerModel.findById(serverId).lean())!.status).toBe("READY");
      expect(await balance()).toBe(350_000);
      expect(await resolveClaimByAdmin(claimId, true, "1", deps)).toBe(true);
      expect((await CloudClaimModel.findById(claimId).lean())!.status).toBe("OFFERED");
    });

    it("deletes both servers when the order expires during a replacement", async () => {
      const { orderId } = await buyReady();
      clock += 6 * DAY;
      access = "closed";
      const claimId = await claimFor(orderId);
      await runClaim(claimId, deps);
      await acceptReplacement(claimId, "77", { ...LINUX, region: "sgp1", regionName: "Singapore" }, deps);
      const replacement = String((await CloudServerModel.findOne({ sequence: 2 }).lean())!._id);
      const sshProblem = deps.sshProblem;
      deps.sshProblem = async () => { clock += 30 * DAY; await sweepCloud(deps); return null; };
      await provisionServer(replacement, deps);
      deps.sshProblem = sshProblem;
      await sweepCloud(deps);
      expect(clouds.main!.servers.size).toBe(0);
      expect((await CloudOrderModel.findById(orderId).lean())!.status).toBe("EXPIRED");
    });
  });

  it("adds traffic per window and alerts once about a nearly used pool", async () => {
    await buyReady();
    clock += 900_000;
    await sampleTraffic(deps);
    clock += 900_000;
    await sampleTraffic(deps);
    expect(await CloudServerModel.findOne().lean()).toMatchObject({ trafficInBytes: 20, trafficOutBytes: 40, trafficEstimated: true });
    await monitorAccounts(deps);
    await monitorAccounts(deps);
    expect(adminMessages.filter((text) => text.includes("Pool traffic"))).toHaveLength(1);
  });
});
