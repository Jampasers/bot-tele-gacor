import { Bot, session } from "grammy";
import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const uri = process.env.MONGODB_TEST_URI;
vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });
vi.hoisted(() => {
  Object.assign(process.env, {
    BOT_TOKEN: "test", MONGODB_URI: "mongodb://127.0.0.1:1/unused", REDIS_URL: "redis://127.0.0.1:1", ADMIN_TELEGRAM_IDS: "1",
    GOPAY_MERCHANT_ID: "m", GOPAY_ACCESS_TOKEN: "t", QRIS_STATIC_PAYLOAD: "q", VPS_CREDENTIAL_SECRET: "test-secret-test-secret",
  });
});

import { clearAvailabilityCache, openRegions } from "../../src/cloud/availability.js";
import type { CloudDeps } from "../../src/cloud/deps.js";
import { encryptSecret } from "../../src/vps/crypto.js";
import { provisionServer } from "../../src/cloud/provision.js";
import { resetCloudPlansOnce } from "../../src/cloud/reset.js";
import { CloudProviderError, type CloudProvider, type CloudServerInfo } from "../../src/cloud/types.js";
import { AuditLogModel, PaymentModel, UserModel, VpsImageModel, WalletLedgerModel } from "../../src/database/models/index.js";
import { BotConfigModel } from "../../src/models/BotConfig.js";
import { sendCloudVpsTestimonial } from "../../src/services/testimonial-channel.js";
import { CloudClaimModel, CloudCredentialModel, CloudOrderModel, CloudPlanModel, CloudServerModel, CloudWarrantyModel } from "../../src/models/Cloud.js";
import type { AdminContext, AdminSession } from "../../src/modules/admin/panel.js";
import { registerCloudAdmin } from "../../src/plugins/cloudadmin/index.js";
import { registerCloudUser } from "../../src/plugins/cloud/index.js";

const KEY = "dop_v1_0123456789abcdef0123456789";
const models = [BotConfigModel, UserModel, PaymentModel, WalletLedgerModel, AuditLogModel, VpsImageModel, CloudCredentialModel, CloudOrderModel, CloudServerModel, CloudClaimModel, CloudPlanModel, CloudWarrantyModel];
interface Sent { method: string; text: string; buttons: { text: string; data: string }[] }
let sent: Sent[];
let servers: Map<string, CloudServerInfo>;
let bot: Bot<AdminContext>;
let updateId = 0;

const provider: CloudProvider = {
  name: "digitalocean",
  account: async () => ({ identity: "acc", name: "Toko", status: "active", serverLimit: 3 }),
  sizes: async () => [{ slug: "s-2vcpu-4gb", vcpus: 2, memoryMb: 4096, diskGb: 80, monthlyUsd: 24, regions: ["sgp1"] }, { slug: "s-1vcpu-512mb-10gb", vcpus: 1, memoryMb: 512, diskGb: 10, monthlyUsd: 4, regions: ["sgp1", "nyc1"] }],
  regions: async () => [{ slug: "sgp1", name: "Singapore 1" }, { slug: "nyc1", name: "New York 1" }],
  listServers: async () => [...servers.values()],
  findServerByName: async (name) => [...servers.values()].find((item) => item.name === name) ?? null,
  getServer: async (id) => servers.get(id) ?? null,
  createServer: async (input) => { const info: CloudServerInfo = { id: String(servers.size + 1), name: input.name, status: "running", ip: "203.0.113.9" }; servers.set(info.id, info); return info; },
  powerOn: async () => undefined, reboot: async () => undefined, deleteServer: async (id) => { servers.delete(id); },
  accountTraffic: async () => ({ usedGb: 1, quotaGb: 10 }), serverTraffic: async () => ({ mode: "add", inBytes: 0, outBytes: 0, estimated: true }),
};
const queued: string[] = [];
const deps: CloudDeps = {
  now: () => new Date(), sleep: async () => undefined, probe: async () => "open", sshProblem: async () => null, showProgress: async () => 1, installWindows: async () => undefined, installerOnline: async () => false,
  createProvider: (_name, token) => { if (token !== KEY) throw new CloudProviderError("invalid_token"); return provider; },
  notify: async (_id, html) => { sent.push({ method: "notify", text: html, buttons: [] }); }, notifyAdmins: async () => undefined, postTestimonial: async () => undefined,
  enqueueProvision: async (id) => { queued.push(id); }, enqueueClaim: async () => undefined,
};
const gateway = { getActiveMerchantId: async () => "m", createInvoice: async (input: { amount: number; reference: string }) => ({ ...input, payload: "p", imageDataUri: "data:image/png;base64,AAAA", expiresAt: new Date(Date.now() + 900_000) }), getPaymentStatus: async () => null };

const person = (id: number) => ({ id, is_bot: false, first_name: "U" + id });
const chat = (id: number, type: "private" | "group") => type === "private" ? { id, type, first_name: "U" + id } : { id: -100, type, title: "G" };
async function press(id: number, data: string, type: "private" | "group" = "private"): Promise<Sent> {
  sent.length = 0;
  updateId += 1;
  await bot.handleUpdate({ update_id: updateId, callback_query: { id: String(updateId), from: person(id), chat_instance: "x", data, message: { message_id: 5, date: 1, chat: chat(id, type), text: "menu" } } } as Parameters<typeof bot.handleUpdate>[0]);
  return sent.filter((item) => item.method !== "answerCallbackQuery").at(-1) ?? sent.at(-1)!;
}
async function write(id: number, text: string): Promise<Sent> {
  sent.length = 0;
  updateId += 1;
  await bot.handleUpdate({ update_id: updateId, message: { message_id: 100 + updateId, date: 1, chat: chat(id, "private"), from: person(id), text } } as Parameters<typeof bot.handleUpdate>[0]);
  return sent.at(-1)!;
}
const button = (message: Sent, label: string): string => {
  const found = message.buttons.find((item) => item.text.includes(label));
  if (!found) throw new Error(`No button "${label}" in: ${message.text} ${JSON.stringify(message.buttons)}`);
  expect(Buffer.byteLength(found.data)).toBeLessThanOrEqual(64);
  return found.data;
};

async function setUpStore(): Promise<string> {
  await press(1, "cvadm:add:digitalocean");
  await write(1, KEY);
  let view = await press(1, "cvadm:sz:digitalocean:0");
  view = await press(1, button(view, "s-2vcpu-4gb"));
  const planId = button(view, "Durasi & Harga").split(":")[2]!;
  await press(1, "cvadm:pr:" + planId);
  await write(1, "30:150000\n1:10000");
  await press(1, "cvadm:ptg:" + planId);
  await press(1, "cvadm:wcadd");
  await write(1, "Garansi 7 Hari | 7 | 1 | 0");
  return planId;
}
async function openCatalog(): Promise<Sent> {
  const view = await press(77, "cv:menu");
  return view.buttons.some((item) => item.text.includes("Saya Setuju")) ? press(77, button(view, "Saya Setuju")) : view;
}
async function buyerSummary(days = "30 hari", os = "Ubuntu 24.04", warranty = "Garansi 7 Hari"): Promise<Sent> {
  let view = await openCatalog();
  view = await press(77, button(view, "2 vCPU"));
  view = await press(77, button(view, days));
  if (view.text.includes("Pilih garansi")) view = await press(77, button(view, warranty));
  view = await press(77, button(view, os));
  return press(77, button(view, "Singapore"));
}

describe.skipIf(!uri)("cloud VPS menus", () => {
  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: "cloud_menu_test_" + process.pid });
    await Promise.all(models.map((model) => model.init()));
  });
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  beforeEach(async () => {
    for (const model of models) await model.deleteMany({});
    sent = []; servers = new Map(); queued.length = 0;
    bot = new Bot<AdminContext>("1:test", { botInfo: { id: 1, is_bot: true, first_name: "b", username: "b" } as NonNullable<ConstructorParameters<typeof Bot>[1]>["botInfo"] });
    bot.api.config.use(async (_prev, method, payload) => {
      const data = payload as { text?: string; caption?: string; reply_markup?: { inline_keyboard?: { text: string; callback_data: string }[][] } };
      sent.push({ method, text: data.text ?? data.caption ?? "", buttons: (data.reply_markup?.inline_keyboard ?? []).flat().map((item) => ({ text: item.text, data: item.callback_data })) });
      return { ok: true, result: true } as never;
    });
    bot.use(session({ initial: (): AdminSession => ({}) }));
    registerCloudUser(bot, deps, gateway);
    registerCloudAdmin(bot, deps);
    await UserModel.create({ telegramId: "77", firstName: "Budi", balance: 200_000 });
  });

  it("stores the key encrypted, removes the message with it, and never shows it", async () => {
    await press(1, "cvadm:add:digitalocean");
    await write(1, KEY);
    expect(sent.some((item) => item.method === "deleteMessage")).toBe(true);
    expect(JSON.stringify(sent)).not.toContain(KEY);
    const stored = (await CloudCredentialModel.findOne().select("+tokenEncrypted").lean())!;
    expect(stored.tokenEncrypted).not.toContain(KEY);
    expect(stored).toMatchObject({ label: "Toko", serverLimit: 3 });
    expect(JSON.stringify(await AuditLogModel.find().lean())).not.toContain(KEY);
  });

  it("offers only the Linode regions where the plan can be created now", async () => {
    clearAvailabilityCache();
    const regions = [{ slug: "sgp1", name: "Singapore 1" }, { slug: "nyc1", name: "New York 1" }];
    expect(await openRegions(deps, "linode", "s-2vcpu-4gb", regions)).toEqual(regions);
    await CloudCredentialModel.create({ provider: "linode", identity: "ln", label: "LN", tokenEncrypted: encryptSecret(KEY) });
    expect(await openRegions(deps, "linode", "s-2vcpu-4gb", regions)).toEqual([regions[0]]);
    expect(await openRegions(deps, "linode", "g7-dedicated-4-2", regions)).toEqual([]);
    expect(await openRegions(deps, "digitalocean", "anything", regions)).toEqual(regions);
    clearAvailabilityCache();
  });

  it("shows the key masked, reveals it only when the admin asks, and records that", async () => {
    await press(1, "cvadm:add:digitalocean");
    await write(1, KEY);
    const id = String((await CloudCredentialModel.findOne().lean())!._id);
    const screen = await press(1, "cvadm:a:" + id);
    expect(screen.text).toContain("dop_…6789");
    expect(screen.text).not.toContain(KEY);
    const shown = await press(1, "cvadm:akey:" + id);
    expect(shown.text).toContain(KEY);
    expect(shown.buttons.some((item) => item.data === "cvadm:a:" + id)).toBe(true);
    expect(await AuditLogModel.countDocuments({ action: "CLOUD_KEY_VIEWED" })).toBe(1);
    await press(77, "cvadm:akey:" + id);
    expect(JSON.stringify(sent)).not.toContain(KEY);
  });

  it("rejects a bad key and keeps every admin screen away from buyers", async () => {
    await press(1, "cvadm:add:digitalocean");
    expect((await write(1, "x".repeat(40))).text).toContain("tidak valid");
    expect(await CloudCredentialModel.countDocuments()).toBe(0);
    await press(77, "cvadm:add:digitalocean");
    await write(77, KEY);
    expect(await CloudCredentialModel.countDocuments()).toBe(0);
  });

  it("goes from admin setup to a delivered server", async () => {
    await setUpStore();
    const summary = await buyerSummary();
    expect(summary.text).toContain("Rp150.000");
    expect(summary.text).toContain("Garansi 7 Hari (7 hari, maks 1x klaim)");
    const pay = button(summary, "Bayar Saldo");
    await press(77, pay);
    await press(77, pay);
    expect((await UserModel.findOne({ telegramId: "77" }).lean())!.balance).toBe(50_000);
    expect(queued).toHaveLength(1);
    await provisionServer(queued[0]!, deps);
    const detail = await press(77, button(await press(77, "cv:my"), "Ubuntu"));
    expect(detail.text).toContain("203.0.113.9");
    expect((await press(77, button(detail, "Lihat Login"))).text).toContain("Password: <code>");
    expect((await press(77, button(detail, "Tidak Bisa Diakses"))).text).toContain("sedang dicek");
    const orderId = String((await CloudOrderModel.findOne().lean())!._id);
    expect((await press(88, "cv:o:" + orderId)).text).toContain("tidak ditemukan");
    expect((await press(88, "cv:cr:" + orderId)).text).not.toContain("Password");
    const refund = await press(1, button(await press(1, "cvadm:o:" + orderId), "Refund"));
    await press(1, button(refund, "Ya, refund"));
    expect((await UserModel.findOne({ telegramId: "77" }).lean())!.balance).toBe(200_000);
  });

  it("refuses to charge when the price changed after the summary was shown", async () => {
    const planId = await setUpStore();
    const summary = await buyerSummary();
    await CloudPlanModel.updateOne({ _id: planId }, { $set: { "prices.1.price": 190_000 } });
    expect((await press(77, button(summary, "Bayar Saldo"))).text).toContain("belum ada yang dibayar");
    expect(await CloudOrderModel.countDocuments()).toBe(0);
  });

  it("sends a QRIS invoice that only its owner can cancel", async () => {
    await setUpStore();
    const invoice = await press(77, button(await buyerSummary(), "Bayar QRIS"));
    expect(invoice.method).toBe("sendPhoto");
    expect((await press(88, button(invoice, "Batal"))).text).toContain("tidak bisa dibatalkan");
    expect((await press(77, button(invoice, "Batal"))).text).toContain("dibatalkan");
    expect((await CloudOrderModel.findOne().lean())!.status).toBe("CANCELLED");
  });

  it("does not take payment when every slot is used", async () => {
    await setUpStore();
    const summary = await buyerSummary();
    await CloudCredentialModel.updateMany({}, { $set: { manualLimit: 0 } });
    expect((await press(77, button(summary, "Bayar Saldo"))).text).toContain("penuh");
    expect((await UserModel.findOne({ telegramId: "77" }).lean())!.balance).toBe(200_000);
  });

  it("offers only Windows images that fit the plan", async () => {
    await setUpStore();
    const image = { category: "windows-client", price: 1, minCpuCores: 1, minStorageGB: 25, biosUrl: "https://example.test/w.gz" };
    await VpsImageModel.create([{ ...image, name: "Windows Muat", minRamGB: 2 }, { ...image, name: "Windows Besar", minRamGB: 16 }, { ...image, name: "Windows Tanpa BIOS", minRamGB: 2, biosUrl: "", uefiUrl: "https://example.test/u.gz" }]);
    const planView = await press(77, button(await openCatalog(), "2 vCPU"));
    const osLabels = async (): Promise<string> => (await press(77, button(await press(77, button(planView, "30 hari")), "Garansi 7 Hari"))).buttons.map((item) => item.text).join("|");
    const labels = await osLabels();
    expect(labels).toContain("Windows Muat");
    expect(labels).not.toContain("Windows Besar");
    expect(labels).not.toContain("Tanpa BIOS");
    const planId = button(planView, "30 hari").split(":")[2]!;
    expect((await press(1, button(await press(1, "cvadm:plan:" + planId), "Windows: ON"))).text).toContain("Windows tidak dijual");
    expect(await osLabels()).not.toContain("Windows Muat");
  });

  it("asks for the terms before showing plans, and again after the admin edits them", async () => {
    const planId = await setUpStore();
    const first = await press(77, "cv:menu");
    expect(first.text).toContain("KETENTUAN LAYANAN");
    expect(first.buttons.some((item) => item.text.includes("vCPU"))).toBe(false);
    // Old or hand-made buttons must not skip the terms.
    expect((await press(77, "cv:p:" + planId)).text).toContain("KETENTUAN LAYANAN");
    expect((await press(77, `cv:d:${planId}:30`)).text).toContain("KETENTUAN LAYANAN");
    const summary = await buyerSummary();
    expect((await press(77, "cv:menu")).text).not.toContain("KETENTUAN");
    await press(1, button(await press(1, button(await press(1, "cvadm:home"), "Edit TOS")), "Ubah TOS"));
    expect((await write(1, "x".repeat(3501))).text).toContain("maksimal 3500");
    expect((await write(1, "Dilarang <mining> & spam")).text).toContain("Dilarang &lt;mining&gt; &amp; spam");
    expect((await press(77, button(summary, "Bayar Saldo"))).text).toContain("Dilarang &lt;mining&gt;");
    expect(await CloudOrderModel.countDocuments()).toBe(0);
    // Agreeing on the old message must not accept the new text unseen.
    expect((await press(77, button(first, "Saya Setuju"))).text).toContain("Dilarang &lt;mining&gt;");
    expect((await openCatalog()).text).toContain("Pilih spek");
  });

  it("lets a Windows buyer add Chrome, and never offers it for Linux", async () => {
    await setUpStore();
    await VpsImageModel.create({ name: "Windows Muat", category: "windows-client", price: 1, minCpuCores: 1, minStorageGB: 25, minRamGB: 2, biosUrl: "https://example.test/w.gz" });
    expect((await buyerSummary()).buttons.some((item) => item.text.includes("Chrome"))).toBe(false);
    const off = await buyerSummary("30 hari", "Windows Muat");
    expect(off.text).toContain("Chrome: tidak dipasang");
    const on = await press(77, button(off, "Chrome"));
    expect(on.text).toContain("Chrome: dipasang");
    // The button from before the change belongs to a summary that is no longer valid.
    await press(77, button(off, "Bayar Saldo"));
    expect(await CloudOrderModel.countDocuments()).toBe(0);
    await press(77, button(on, "Bayar Saldo"));
    expect([(await CloudOrderModel.findOne().lean())!.installChrome, (await CloudServerModel.findOne().lean())!.installChrome]).toEqual([true, true]);
  });

  it("lets the admin delete a server without a refund after confirming", async () => {
    await setUpStore();
    await press(77, button(await buyerSummary(), "Bayar Saldo"));
    await provisionServer(queued[0]!, deps);
    const orderId = String((await CloudOrderModel.findOne().lean())!._id);
    await press(77, "cvadm:tmok:" + orderId);
    expect((await CloudOrderModel.findOne().lean())!.status).toBe("ACTIVE");
    const confirm = await press(1, button(await press(1, "cvadm:o:" + orderId), "Hapus Tanpa Refund"));
    expect((await CloudOrderModel.findOne().lean())!.status).toBe("ACTIVE");
    await press(1, button(confirm, "Ya, hapus tanpa refund"));
    expect(sent.some((item) => item.method === "notify" && item.text.includes("melanggar Ketentuan Layanan"))).toBe(true);
    expect((await CloudOrderModel.findOne().lean())!.status).toBe("DELETING");
    expect((await UserModel.findOne({ telegramId: "77" }).lean())!.balance).toBe(50_000);
  });

  it("posts a testimonial with a masked buyer id, only when switched on", async () => {
    const input = { orderNumber: "CVM-1", spec: "2 vCPU", osName: "Windows 10 + Chrome", region: "Singapore", days: 30, price: 150_000, method: "SALDO BOT", buyer: { telegramId: "123456789", firstName: "Budi <b>" } };
    expect((await sendCloudVpsTestimonial(bot, input)).sent).toBe(false);
    await BotConfigModel.findOneAndUpdate({}, { $set: { testimonialEnabled: true, testimonialChannel: "@testi" } }, { upsert: true });
    expect((await sendCloudVpsTestimonial(bot, input)).sent).toBe(true);
    const post = sent.find((item) => item.method === "sendPhoto")!;
    expect(post.text).toContain("Windows 10 + Chrome");
    expect(post.text).toContain("Budi &lt;b&gt;");
    expect(post.text).not.toContain("123456789");
  });

  it("lets the buyer pick a global warranty category that fits the duration, and charges its fee", async () => {
    await setUpStore();
    await press(1, "cvadm:wcadd");
    expect((await write(1, "Full | full | 3")).text).toContain("4 bagian");
    await write(1, "Full Garansi | full | 3 | 25.000");
    const choices = await press(77, button(await press(77, button(await openCatalog(), "2 vCPU")), "30 hari"));
    expect(choices.text).toContain("Pilih garansi");
    expect(choices.text).toContain("selama masa aktif, maks 3x klaim");
    // The 7-day category is longer than a 1-day rental; only the full-term one fits.
    const short = await press(77, button(await press(77, button(await openCatalog(), "2 vCPU")), "1 hari"));
    expect(short.buttons.map((item) => item.text).join("|")).not.toContain("Garansi 7 Hari");
    expect(short.buttons.map((item) => item.text).join("|")).toContain("Full Garansi");
    const summary = await buyerSummary("30 hari", "Ubuntu 24.04", "Full Garansi");
    expect(summary.text).toContain("Biaya garansi: Rp25.000");
    expect(summary.text).toContain("Total: <b>Rp175.000</b>");
    // A fee change after the summary must not charge the old total.
    const full = (await CloudWarrantyModel.findOne({ name: "Full Garansi" }).lean())!;
    await press(1, "cvadm:wced:" + String(full._id));
    await write(1, "Full Garansi | full | 3 | 30000");
    expect((await press(77, button(summary, "Bayar Saldo"))).text).toContain("belum ada yang dibayar");
    await press(77, button(await buyerSummary("30 hari", "Ubuntu 24.04", "Full Garansi"), "Bayar Saldo"));
    expect((await UserModel.findOne({ telegramId: "77" }).lean())!.balance).toBe(20_000);
    expect(await CloudOrderModel.findOne().lean()).toMatchObject({ warrantyName: "Full Garansi", warrantyDays: 30, maxClaims: 3, warrantyFee: 30_000, price: 180_000 });
    await provisionServer(queued[0]!, deps);
    const order = (await CloudOrderModel.findOne().lean())!;
    expect(order.warrantyUntil!.getTime()).toBe(order.expiresAt!.getTime());
  });

  it("sells without warranty when no category fits, and hides categories the admin switched off", async () => {
    await setUpStore();
    const seven = (await CloudWarrantyModel.findOne().lean())!;
    await press(1, button(await press(1, "cvadm:wc:" + String(seven._id)), "Sembunyikan"));
    const summary = await buyerSummary();
    expect(summary.text).toContain("Tanpa garansi");
    await press(77, button(summary, "Bayar Saldo"));
    await provisionServer(queued[0]!, deps);
    expect(await CloudOrderModel.findOne().lean()).toMatchObject({ warrantyDays: 0, maxClaims: 0, warrantyUntil: null, warrantyName: "" });
    expect((await press(77, button(await press(77, "cv:my"), "Ubuntu"))).buttons.some((item) => item.text.includes("Tidak Bisa Diakses"))).toBe(false);
  });

  it("removes Cloud VPS products once at startup and leaves orders alone", async () => {
    const planId = await setUpStore();
    await press(77, button(await buyerSummary(), "Bayar Saldo"));
    expect(await resetCloudPlansOnce()).toBe(1);
    expect(await CloudPlanModel.countDocuments()).toBe(0);
    expect(await CloudOrderModel.countDocuments()).toBe(1);
    expect(await CloudWarrantyModel.countDocuments()).toBe(1);
    await setUpStore();
    expect(await resetCloudPlansOnce()).toBeNull();
    expect(await CloudPlanModel.countDocuments()).toBe(1);
    expect(planId).not.toBe(String((await CloudPlanModel.findOne().lean())!._id));
  });

  it("stays silent about orders in group chats", async () => {
    expect((await press(77, "cv:my", "group")).text).toContain("chat pribadi");
  });

  it("will not start selling a plan without prices", async () => {
    await press(1, "cvadm:add:digitalocean");
    await write(1, KEY);
    const view = await press(1, button(await press(1, "cvadm:sz:digitalocean:0"), "s-2vcpu-4gb"));
    expect((await press(1, button(view, "Mulai Jual"))).text).toContain("Isi durasi");
    expect((await CloudPlanModel.findOne().lean())!.isActive).toBe(false);
  });
});
