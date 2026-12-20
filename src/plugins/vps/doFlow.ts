import { randomUUID } from "node:crypto";
import { Bot, InlineKeyboard, InputFile } from "grammy";
import type { Queue } from "bullmq";
import { PaymentModel, UserModel, VpsImageModel, VpsInstallOrderModel } from "../../database/models/index.js";
import type { VpsImageRecord, VpsInstallOrderRecord } from "../../database/models/index.js";
import type { AdminContext } from "../../modules/admin/panel.js";
import type { DynamicGoBizGateway } from "../../modules/payments/settings.js";
import { allocateUniqueAmount } from "../../modules/payments/settlement.js";
import { logger } from "../../shared/logger.js";
import type { QueuePayload } from "../../workers/queues/index.js";
import {
  DigitalOceanClient,
  DigitalOceanError,
  filterEligibleLinuxImages,
  filterEligibleRegions,
  filterEligibleSizes,
  formatDoSizeLabel,
  pickBestUbuntuImage,
  type SizeRequirement,
} from "../../vps/digitalOcean.js";
import { doTokenVault } from "../../vps/doTokenVault.js";
import { formatFreeAccessExpiry, getActiveVpsFreeAccess } from "../../vps/freeAccess.js";
import { formatAverageDurationLabel } from "../../vps/installStats.js";
import { loadVpsInstallerSettings, resolveVpsInstallerPrice, resolveVpsWallpaperUrl } from "../../vps/settings.js";
import { chargeVpsBalance, refundVpsBalance } from "../../vps/wallet.js";
import { clearVpsSession } from "./input.js";

const PAGE_SIZE = 8;
const DO_BUYER_DISABLED_MESSAGE = "Fitur Create VPS DigitalOcean (Akun Buyer) sedang dinonaktifkan oleh admin.";

async function isDoBuyerEnabled(): Promise<boolean> {
  const settings = await loadVpsInstallerSettings();
  return settings.doBuyerEnabled;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function resolveDoOrderPrice(winImage?: Pick<VpsImageRecord, "price" | "wallpaperUrl"> | null): Promise<{
  price: number;
  wallpaperUrl?: string;
}> {
  const settings = await loadVpsInstallerSettings();
  if (winImage) {
    return {
      price: resolveVpsInstallerPrice(winImage.price, settings.globalPrice),
      wallpaperUrl: resolveVpsWallpaperUrl(settings.globalWallpaperUrl, winImage.wallpaperUrl),
    };
  }
  if (settings.globalPrice !== null) {
    return { price: settings.globalPrice };
  }
  const fallback = await VpsImageModel.findOne({ isActive: true }).sort({ price: 1 }).select("price").lean();
  return { price: fallback?.price ?? 25_000 };
}

function doCheckoutKeyboard(ctx: AdminContext, hasFreeAccess: boolean): InlineKeyboard {
  const kb = new InlineKeyboard();
  if (ctx.session.vpsDoOsFamily === "windows") {
    const selected = ctx.session.vpsInstallChrome === true;
    kb.text(selected ? "✅ Chrome (Gratis)" : "➕ Chrome (Gratis)", "vps:do:toggle-chrome").row();
  }
  if (hasFreeAccess) {
    kb.text("🎁 Mulai Gratis (Free Akses)", "vps:do:pay-free").row();
  } else {
    kb.text("💳 Bayar Saldo", "vps:do:pay")
      .text("📱 Bayar QRIS", "vps:do:pay-qris")
      .row();
  }
  kb.text("⬅️ Pilih Ulang", "vps:mode:do").text("❌ Batal", "vps:cancel");
  return kb;
}

async function renderDoRegions(ctx: AdminContext, page = 0): Promise<void> {
  const regions = ctx.session.vpsDoRegionsCache ?? [];
  if (!regions.length) {
    await ctx.reply("❌ Tidak ada region DigitalOcean yang eligible untuk pilihan ini.", {
      reply_markup: new InlineKeyboard().text("⬅️ Kembali", "vps:mode:do"),
    });
    return;
  }
  const safePage = Math.max(0, Math.min(page, Math.max(0, Math.ceil(regions.length / PAGE_SIZE) - 1)));
  const slice = regions.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const totalPages = Math.ceil(regions.length / PAGE_SIZE);

  const kb = new InlineKeyboard();
  for (const r of slice) {
    kb.text(`🌍 ${r.name} (${r.slug})`, "vps:do:reg:" + r.slug).row();
  }
  if (safePage > 0) kb.text("⬅️ Prev", "vps:do:regpage:" + (safePage - 1));
  if (safePage < totalPages - 1) kb.text("Next ➡️", "vps:do:regpage:" + (safePage + 1));
  if (safePage > 0 || safePage < totalPages - 1) kb.row();
  kb.text("❌ Batal", "vps:cancel");

  await ctx.reply(
    `🌍 <b>PILIH REGION DIGITALOCEAN</b> (Hal ${safePage + 1}/${totalPages})\n\n` +
    `Menampilkan semua region yang eligible di akun DigitalOcean Anda:`,
    { parse_mode: "HTML", reply_markup: kb },
  );
}

async function renderDoLinuxImages(ctx: AdminContext, page = 0): Promise<void> {
  const images = ctx.session.vpsDoImagesCache ?? [];
  if (!images.length) {
    await ctx.reply("❌ Tidak ada distro Linux yang tersedia di region ini.", {
      reply_markup: new InlineKeyboard().text("⬅️ Pilih Region Lain", "vps:do:regpage:0"),
    });
    return;
  }
  const safePage = Math.max(0, Math.min(page, Math.max(0, Math.ceil(images.length / PAGE_SIZE) - 1)));
  const slice = images.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const totalPages = Math.ceil(images.length / PAGE_SIZE);

  const kb = new InlineKeyboard();
  for (const img of slice) {
    const label = `${img.distribution} ${img.name}`.trim().slice(0, 48);
    kb.text(`🐧 ${label}`, "vps:do:img:" + img.slug).row();
  }
  if (safePage > 0) kb.text("⬅️ Prev", "vps:do:imgpage:" + (safePage - 1));
  if (safePage < totalPages - 1) kb.text("Next ➡️", "vps:do:imgpage:" + (safePage + 1));
  if (safePage > 0 || safePage < totalPages - 1) kb.row();
  kb.text("⬅️ Ganti Region", "vps:do:regpage:0").text("❌ Batal", "vps:cancel");

  await ctx.reply(
    `🐧 <b>PILIH DISTRO LINUX</b> (Hal ${safePage + 1}/${totalPages})\n` +
    `🌍 Region: <b>${escapeHtml(ctx.session.vpsDoRegionName ?? ctx.session.vpsDoRegion ?? "")}</b>\n\n` +
    `Menampilkan semua distro Linux yang eligible di akun DO Anda:`,
    { parse_mode: "HTML", reply_markup: kb },
  );
}

async function renderDoSizes(ctx: AdminContext, page = 0): Promise<void> {
  const sizes = ctx.session.vpsDoSizesCache ?? [];
  if (!sizes.length) {
    await ctx.reply("❌ Tidak ada size droplet yang memenuhi syarat di region ini. Coba region lain.", {
      reply_markup: new InlineKeyboard().text("⬅️ Pilih Region Lain", "vps:do:regpage:0"),
    });
    return;
  }
  const safePage = Math.max(0, Math.min(page, Math.max(0, Math.ceil(sizes.length / PAGE_SIZE) - 1)));
  const slice = sizes.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const totalPages = Math.ceil(sizes.length / PAGE_SIZE);

  const kb = new InlineKeyboard();
  for (const s of slice) {
    kb.text(`⚙️ ${s.label}`, "vps:do:size:" + s.slug).row();
  }
  if (safePage > 0) kb.text("⬅️ Prev", "vps:do:sizepage:" + (safePage - 1));
  if (safePage < totalPages - 1) kb.text("Next ➡️", "vps:do:sizepage:" + (safePage + 1));
  if (safePage > 0 || safePage < totalPages - 1) kb.row();
  kb.text("⬅️ Ganti Region", "vps:do:regpage:0").text("❌ Batal", "vps:cancel");

  const filterNote = ctx.session.vpsDoOsFamily === "windows"
    ? "\n<i>Size sudah difilter otomatis sesuai syarat minimum image Windows.</i>"
    : "";
  await ctx.reply(
    `⚙️ <b>PILIH SPEK DROPLET DIGITALOCEAN</b> (Hal ${safePage + 1}/${totalPages})\n` +
    `🌍 Region: <b>${escapeHtml(ctx.session.vpsDoRegionName ?? ctx.session.vpsDoRegion ?? "")}</b>` +
    filterNote,
    { parse_mode: "HTML", reply_markup: kb },
  );
}

async function renderDoCheckout(ctx: AdminContext): Promise<void> {
  if (!ctx.from) return;
  const osFamily = ctx.session.vpsDoOsFamily;
  const region = ctx.session.vpsDoRegion;
  const size = ctx.session.vpsDoSize;
  const doImageSlug = ctx.session.vpsDoImageSlug;
  if (!osFamily || !region || !size || !doImageSlug) {
    await ctx.reply("❌ Sesi DigitalOcean tidak lengkap. Silakan mulai ulang.", {
      reply_markup: new InlineKeyboard().text("☁️ Create VPS DO", "vps:mode:do"),
    });
    return;
  }

  const winImage = osFamily === "windows" && ctx.session.vpsImageId
    ? await VpsImageModel.findOne({ _id: ctx.session.vpsImageId, isActive: true }).lean<VpsImageRecord>()
    : null;
  if (osFamily === "windows" && !winImage) {
    await ctx.reply("❌ Image Windows tidak lagi aktif. Silakan pilih ulang.");
    clearVpsSession(ctx);
    return;
  }

  const [{ price }, freeAccess] = await Promise.all([
    resolveDoOrderPrice(winImage),
    getActiveVpsFreeAccess(String(ctx.from.id)),
  ]);

  const priceLine = freeAccess
    ? `💰 Biaya: <s>Rp${price.toLocaleString("id-ID")}</s> <b>GRATIS (Free Akses)</b>\n🎁 Berlaku: ${formatFreeAccessExpiry(freeAccess.expiresAt)}`
    : `💰 Biaya: <b>Rp${price.toLocaleString("id-ID")}</b>`;

  const osLine = osFamily === "windows" && winImage
    ? `🪟 OS Target: <b>${escapeHtml(winImage.name)}</b>\n🐧 Base Droplet DO: <code>${escapeHtml(doImageSlug)}</code> (Ubuntu otomatis)`
    : `🐧 OS Droplet: <b>${escapeHtml(ctx.session.vpsDoImageName ?? doImageSlug)}</b> (<code>${escapeHtml(doImageSlug)}</code>)`;

  const noteLine = osFamily === "windows"
    ? "🚀 Bot akan create droplet Ubuntu di DO Anda, cek IP tidak diblokir Indonesia, lalu otomatis install Windows + kirim akses RDP."
    : "🚀 Bot akan create droplet Linux di DO Anda, cek IP tidak diblokir Indonesia, lalu langsung kirim IP & password root SSH.";

  await ctx.reply(
    `☁️ <b>KONFIRMASI CREATE VPS DIGITALOCEAN</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `${osLine}\n` +
    `🌍 Region: <b>${escapeHtml(ctx.session.vpsDoRegionName ?? region)}</b> (<code>${escapeHtml(region)}</code>)\n` +
    `⚙️ Spek: <b>${escapeHtml(ctx.session.vpsDoSizeLabel ?? size)}</b> (<code>${escapeHtml(size)}</code>)\n` +
    `${priceLine}\n\n` +
    `${noteLine}\n` +
    `🛡️ <i>Jika IP terblokir di Indonesia, droplet otomatis di-destroy & dibuat ulang. Jika gagal, droplet di-destroy & saldo di-refund.</i>`,
    { parse_mode: "HTML", reply_markup: doCheckoutKeyboard(ctx, Boolean(freeAccess)) },
  );
}

export async function handleDoTokenTextInput(
  ctx: AdminContext,
  input: string,
  queue: Queue<QueuePayload>,
  createVpsJobId: (orderId: string) => string,
): Promise<boolean> {
  const action = ctx.session.vpsAction;
  if (action !== "do_token" && action !== "do_retry_token") return false;
  if (!ctx.from) return true;

  const telegramId = String(ctx.from.id);
  // Immediately delete the buyer's token message from Telegram chat.
  await ctx.deleteMessage().catch(() => undefined);

  if (!(await isDoBuyerEnabled())) {
    if (ctx.session.vpsDoRetryOrderId) {
      doTokenVault.delete(telegramId, ctx.session.vpsDoRetryOrderId);
    }
    clearVpsSession(ctx);
    await ctx.reply(DO_BUYER_DISABLED_MESSAGE + " Token tidak diproses.");
    return true;
  }

  const token = input.trim();
  if (!token || token.length < 20) {
    await ctx.reply("❌ Format token DigitalOcean tidak valid. Kirim ulang token API DigitalOcean Anda.");
    return true;
  }

  if (action === "do_retry_token") {
    const orderId = ctx.session.vpsDoRetryOrderId;
    if (!orderId) {
      ctx.session.vpsAction = undefined;
      await ctx.reply("❌ Order tidak ditemukan.");
      return true;
    }
    const order = await VpsInstallOrderModel.findById(orderId).lean();
    const user = await UserModel.findOne({ telegramId }).select("_id").lean();
    if (!order || !user || String(order.userId) !== String(user._id) || order.status !== "NEEDS_DO_TOKEN") {
      ctx.session.vpsAction = undefined;
      ctx.session.vpsDoRetryOrderId = undefined;
      await ctx.reply("❌ Order sudah tidak menunggu token DigitalOcean.");
      return true;
    }

    await ctx.reply("🔍 Memvalidasi ulang token DigitalOcean...");
    try {
      const client = new DigitalOceanClient(token);
      const account = await client.account();
      if (account.status === "locked") {
        await ctx.reply("❌ Akun DigitalOcean ini berstatus locked. Tidak dapat membuat droplet.");
        return true;
      }
      if (order.doAccountId && account.identity !== order.doAccountId) {
        await ctx.reply("❌ Token ini berasal dari akun/team DigitalOcean yang berbeda. Kirim token dari akun yang sama.");
        return true;
      }
      doTokenVault.put(telegramId, orderId, token, account.identity);
      await VpsInstallOrderModel.updateOne(
        { _id: order._id, status: "NEEDS_DO_TOKEN" },
        { $set: { status: "PAID", currentStep: "queued", progress: 1, failureReason: undefined } },
      );
      ctx.session.vpsAction = undefined;
      ctx.session.vpsDoRetryOrderId = undefined;
      await queue.add(
        "vps-install",
        { vpsInstallOrderId: orderId },
        { jobId: createVpsJobId(orderId), attempts: 1, removeOnComplete: true },
      );
      await ctx.reply("✅ Token terverifikasi (hanya di memori). Proses create VPS DigitalOcean dilanjutkan!");
    } catch (error: unknown) {
      const msg = error instanceof DigitalOceanError ? error.message : "Gagal memvalidasi token DigitalOcean.";
      await ctx.reply("❌ " + msg + "\n\nKirim ulang token atau batalkan.", {
        reply_markup: new InlineKeyboard()
          .text("💰 Refund ke Saldo", "vps:refund:" + orderId)
          .text("❌ Batal", "vps:cancel"),
      });
    }
    return true;
  }

  // Normal wizard flow (do_token)
  const osFamily = ctx.session.vpsDoOsFamily;
  if (!osFamily) {
    clearVpsSession(ctx);
    await ctx.reply("❌ Sesi tidak lengkap. Silakan mulai ulang dari menu VPS Installer.");
    return true;
  }

  let winReq: SizeRequirement = {};
  if (osFamily === "windows") {
    const winImage = ctx.session.vpsImageId
      ? await VpsImageModel.findOne({ _id: ctx.session.vpsImageId, isActive: true }).lean<VpsImageRecord>()
      : null;
    if (!winImage) {
      clearVpsSession(ctx);
      await ctx.reply("❌ Image Windows tidak ditemukan. Mulai ulang.");
      return true;
    }
    winReq = {
      minStorageGB: winImage.minStorageGB,
      minRamGB: winImage.minRamGB,
      minCpuCores: winImage.minCpuCores,
    };
  }

  await ctx.reply("🔍 Memvalidasi token & mengambil region, distro, dan size yang eligible di akun DO Anda...");
  try {
    const client = new DigitalOceanClient(token);
    const [account, regions, sizes, images] = await Promise.all([
      client.account(),
      client.regions(),
      client.sizes(),
      client.images(),
    ]);

    if (account.status === "locked") {
      await ctx.reply("❌ Akun DigitalOcean ini berstatus <b>locked</b>. Gunakan akun yang aktif.", { parse_mode: "HTML" });
      return true;
    }

    const eligibleRegions = filterEligibleRegions(regions, sizes, images, osFamily, winReq);
    if (!eligibleRegions.length) {
      await ctx.reply(
        "❌ Tidak ditemukan region/size yang eligible di akun DigitalOcean Anda untuk pilihan OS ini.",
        { reply_markup: new InlineKeyboard().text("⬅️ Pilih Ulang", "vps:mode:do") },
      );
      return true;
    }

    doTokenVault.put(telegramId, "draft", token, account.identity);
    ctx.session.vpsAction = undefined;
    ctx.session.vpsDoAccountId = account.identity;
    ctx.session.vpsDoRegionsCache = eligibleRegions.map((r) => ({ slug: r.slug, name: r.name }));

    await renderDoRegions(ctx, 0);
  } catch (error: unknown) {
    const msg = error instanceof DigitalOceanError ? error.message : "Gagal menghubungi API DigitalOcean.";
    await ctx.reply("❌ " + msg + "\n\nPastikan token memiliki izin Read + Write, lalu kirim ulang token Anda.", {
      reply_markup: new InlineKeyboard().text("❌ Batal", "vps:cancel"),
    });
  }
  return true;
}

export function registerDoVpsHandlers(
  bot: Bot<AdminContext>,
  queue: Queue<QueuePayload>,
  createVpsJobId: (orderId: string) => string,
  gateway?: DynamicGoBizGateway,
): void {
  bot.callbackQuery(/^vps:do:/, async (ctx, next) => {
    if (await isDoBuyerEnabled()) return await next();
    await ctx.answerCallbackQuery({ text: DO_BUYER_DISABLED_MESSAGE, show_alert: true });
  });

  bot.callbackQuery("vps:mode:do", async (ctx) => {
    if (!(await isDoBuyerEnabled())) {
      await ctx.answerCallbackQuery({ text: DO_BUYER_DISABLED_MESSAGE, show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    clearVpsSession(ctx);
    ctx.session.vpsProvisionMode = "digitalocean";

    const [{ price }, freeAccess] = await Promise.all([
      resolveDoOrderPrice(null),
      ctx.from ? getActiveVpsFreeAccess(String(ctx.from.id)) : Promise.resolve(null),
    ]);
    const priceText = freeAccess
      ? `🎁 <b>GRATIS (Free Akses)</b> · Berlaku ${formatFreeAccessExpiry(freeAccess.expiresAt)}`
      : `💰 Harga: <b>Rp${price.toLocaleString("id-ID")}</b> (sama untuk Windows & Linux)`;

    const kb = new InlineKeyboard()
      .text("🪟 Windows (Ubuntu DO → Install Windows)", "vps:do:os:windows")
      .row()
      .text("🐧 Linux (Create Droplet DO Langsung Kirim)", "vps:do:os:linux")
      .row()
      .text("⬅️ Kembali", "vps:catalog");

    await ctx.reply(
      `☁️ <b>CREATE VPS DIGITALOCEAN (AKUN BUYER)</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `${priceText}\n\n` +
      `Pilih jenis OS yang ingin dibuat:\n` +
      `• <b>Windows</b> — Create droplet Ubuntu di DO Anda → otomatis install Windows + RDP.\n` +
      `• <b>Linux</b> — Create droplet Linux di DO Anda → langsung kirim IP & password root SSH.\n\n` +
      `🔒 <i>Token DigitalOcean Anda tidak pernah disimpan ke database (hanya sementara di memori saat proses berjalan).</i>`,
      { parse_mode: "HTML", reply_markup: kb },
    );
  });

  bot.callbackQuery("vps:do:os:windows", async (ctx) => {
    await ctx.answerCallbackQuery();
    const [images, settings, freeAccess] = await Promise.all([
      VpsImageModel.find({ isActive: true }).sort({ category: 1, name: 1 }).lean(),
      loadVpsInstallerSettings(),
      ctx.from ? getActiveVpsFreeAccess(String(ctx.from.id)) : Promise.resolve(null),
    ]);
    if (!images.length) {
      return void await ctx.reply("Belum ada image Windows yang aktif.", {
        reply_markup: new InlineKeyboard().text("⬅️ Kembali", "vps:mode:do"),
      });
    }
    ctx.session.vpsProvisionMode = "digitalocean";
    ctx.session.vpsDoOsFamily = "windows";
    const kb = new InlineKeyboard();
    for (const image of images) {
      const price = resolveVpsInstallerPrice(image.price, settings.globalPrice);
      const priceLabel = freeAccess ? "🎁 GRATIS" : `Rp${price.toLocaleString("id-ID")}`;
      kb.text(`${image.name} (${image.minRamGB}G/${image.minStorageGB}G) · ${priceLabel}`, "vps:do:winimg:" + image._id).row();
    }
    kb.text("⬅️ Pilih OS", "vps:mode:do");
    await ctx.reply(
      `🪟 <b>PILIH IMAGE WINDOWS (DIGITALOCEAN)</b>\n\n` +
      `Droplet DO akan dibuat otomatis memakai <b>Ubuntu</b>, lalu langsung di-install Windows pilihan Anda.\n` +
      `Size droplet DO nanti otomatis difilter sesuai syarat minimum image.`,
      { parse_mode: "HTML", reply_markup: kb },
    );
  });

  bot.callbackQuery(/^vps:do:winimg:([a-f\d]{24})$/i, async (ctx) => {
    await ctx.answerCallbackQuery();
    const image = await VpsImageModel.findOne({ _id: ctx.match[1], isActive: true }).lean<VpsImageRecord>();
    if (!image) return void await ctx.reply("Image Windows tidak tersedia.");

    ctx.session.vpsProvisionMode = "digitalocean";
    ctx.session.vpsDoOsFamily = "windows";
    ctx.session.vpsImageId = String(image._id);
    ctx.session.vpsInstallChrome = false;
    ctx.session.vpsAction = "do_token";

    await ctx.reply(
      `🔑 <b>KIRIM TOKEN API DIGITALOCEAN</b>\n\n` +
      `🪟 Image: <b>${escapeHtml(image.name)}</b>\n` +
      `📋 Syarat min: ${image.minCpuCores} vCPU · ${image.minRamGB} GB RAM · ${image.minStorageGB} GB Disk\n` +
      `⏱️ Rata-rata install: ${formatAverageDurationLabel(image.avgInstallDurationMs, image.installDurationCount)}\n\n` +
      `Kirim <b>Personal Access Token DigitalOcean</b> (izin Read + Write) di chat ini.\n` +
      `🔒 <i>Pesan Anda akan langsung dihapus otomatis & token TIDAK disimpan ke database.</i>`,
      { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("❌ Batal", "vps:cancel") },
    );
  });

  bot.callbackQuery("vps:do:os:linux", async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.vpsProvisionMode = "digitalocean";
    ctx.session.vpsDoOsFamily = "linux";
    ctx.session.vpsImageId = undefined;
    ctx.session.vpsInstallChrome = false;
    ctx.session.vpsAction = "do_token";

    await ctx.reply(
      `🔑 <b>KIRIM TOKEN API DIGITALOCEAN</b>\n\n` +
      `🐧 Mode: <b>Linux Droplet (Create & Langsung Kirim)</b>\n\n` +
      `Kirim <b>Personal Access Token DigitalOcean</b> (izin Read + Write) di chat ini.\n` +
      `🔒 <i>Pesan Anda akan langsung dihapus otomatis & token TIDAK disimpan ke database.</i>`,
      { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("❌ Batal", "vps:cancel") },
    );
  });

  bot.callbackQuery(/^vps:do:regpage:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderDoRegions(ctx, Number(ctx.match[1]));
  });

  bot.callbackQuery(/^vps:do:reg:([a-z0-9-]+)$/i, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Memuat opsi region..." });
    if (!ctx.from) return;
    const telegramId = String(ctx.from.id);
    const regionSlug = ctx.match[1] ?? "";
    const osFamily = ctx.session.vpsDoOsFamily;
    const tokenEntry = doTokenVault.get(telegramId, "draft");
    if (!tokenEntry || !osFamily) {
      ctx.session.vpsAction = "do_token";
      return void await ctx.reply("⚠️ Sesi token sementara habis. Silakan kirim ulang token DigitalOcean Anda.");
    }

    try {
      const client = new DigitalOceanClient(tokenEntry.token);
      const [regions, sizes, images] = await Promise.all([
        client.regions(),
        client.sizes(),
        client.images(),
      ]);
      const region = regions.find((r) => r.slug === regionSlug && r.available);
      if (!region) {
        return void await ctx.reply("❌ Region ini sedang tidak tersedia. Pilih region lain.", {
          reply_markup: new InlineKeyboard().text("⬅️ Pilih Region", "vps:do:regpage:0"),
        });
      }

      ctx.session.vpsDoRegion = region.slug;
      ctx.session.vpsDoRegionName = region.name;
      ctx.session.vpsDoSize = undefined;
      ctx.session.vpsDoSizeLabel = undefined;

      if (osFamily === "windows") {
        const winImage = ctx.session.vpsImageId
          ? await VpsImageModel.findOne({ _id: ctx.session.vpsImageId, isActive: true }).lean<VpsImageRecord>()
          : null;
        if (!winImage) {
          clearVpsSession(ctx);
          return void await ctx.reply("❌ Image Windows tidak lagi aktif.");
        }
        const ubuntu = pickBestUbuntuImage(images, region.slug);
        if (!ubuntu) {
          return void await ctx.reply("❌ Image Ubuntu tidak tersedia di region ini. Pilih region lain.", {
            reply_markup: new InlineKeyboard().text("⬅️ Pilih Region", "vps:do:regpage:0"),
          });
        }
        ctx.session.vpsDoImageSlug = ubuntu.slug;
        ctx.session.vpsDoImageName = ubuntu.name;

        const eligibleSizes = filterEligibleSizes(sizes, region, {
          minStorageGB: Math.max(winImage.minStorageGB, ubuntu.minDiskSize),
          minRamGB: winImage.minRamGB,
          minCpuCores: winImage.minCpuCores,
        });
        ctx.session.vpsDoSizesCache = eligibleSizes.map((s) => ({
          slug: s.slug,
          label: formatDoSizeLabel(s),
          memory: s.memory,
          vcpus: s.vcpus,
          disk: s.disk,
          priceMonthly: s.priceMonthly,
        }));
        await renderDoSizes(ctx, 0);
        return;
      }

      // Linux: show all eligible Linux distribution images for this region
      const eligibleImages = filterEligibleLinuxImages(images, region.slug);
      ctx.session.vpsDoImagesCache = eligibleImages.map((img) => ({
        slug: img.slug,
        name: img.name,
        distribution: img.distribution,
        minDiskSize: img.minDiskSize,
      }));
      await renderDoLinuxImages(ctx, 0);
    } catch (error: unknown) {
      const msg = error instanceof DigitalOceanError ? error.message : "Gagal memuat data region DigitalOcean.";
      await ctx.reply("❌ " + msg);
    }
  });

  bot.callbackQuery(/^vps:do:imgpage:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderDoLinuxImages(ctx, Number(ctx.match[1]));
  });

  bot.callbackQuery(/^vps:do:img:([a-z0-9._-]+)$/i, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Memuat spek droplet..." });
    if (!ctx.from) return;
    const telegramId = String(ctx.from.id);
    const slug = ctx.match[1] ?? "";
    const regionSlug = ctx.session.vpsDoRegion;
    const tokenEntry = doTokenVault.get(telegramId, "draft");
    if (!tokenEntry || !regionSlug) {
      ctx.session.vpsAction = "do_token";
      return void await ctx.reply("⚠️ Sesi token sementara habis. Silakan kirim ulang token DigitalOcean Anda.");
    }

    const cachedImg = ctx.session.vpsDoImagesCache?.find((img) => img.slug === slug);
    try {
      const client = new DigitalOceanClient(tokenEntry.token);
      const [regions, sizes, images] = await Promise.all([
        client.regions(),
        client.sizes(),
        cachedImg ? Promise.resolve(null) : client.images(),
      ]);
      const region = regions.find((r) => r.slug === regionSlug && r.available);
      const imgInfo = cachedImg ?? images?.find((i) => i.slug === slug);
      if (!region || !imgInfo) {
        return void await ctx.reply("❌ Distro atau region tidak tersedia lagi.");
      }

      ctx.session.vpsDoImageSlug = imgInfo.slug;
      ctx.session.vpsDoImageName = `${imgInfo.distribution} ${imgInfo.name}`.trim();

      const eligibleSizes = filterEligibleSizes(sizes, region, {
        minStorageGB: imgInfo.minDiskSize,
      });
      ctx.session.vpsDoSizesCache = eligibleSizes.map((s) => ({
        slug: s.slug,
        label: formatDoSizeLabel(s),
        memory: s.memory,
        vcpus: s.vcpus,
        disk: s.disk,
        priceMonthly: s.priceMonthly,
      }));
      await renderDoSizes(ctx, 0);
    } catch (error: unknown) {
      const msg = error instanceof DigitalOceanError ? error.message : "Gagal memuat size droplet.";
      await ctx.reply("❌ " + msg);
    }
  });

  bot.callbackQuery(/^vps:do:sizepage:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderDoSizes(ctx, Number(ctx.match[1]));
  });

  bot.callbackQuery(/^vps:do:size:([a-z0-9-]+)$/i, async (ctx) => {
    await ctx.answerCallbackQuery();
    const slug = ctx.match[1] ?? "";
    const found = ctx.session.vpsDoSizesCache?.find((s) => s.slug === slug);
    if (!found) {
      return void await ctx.reply("❌ Size tidak ditemukan. Pilih ulang dari daftar.", {
        reply_markup: new InlineKeyboard().text("⬅️ Pilih Size", "vps:do:sizepage:0"),
      });
    }
    ctx.session.vpsDoSize = found.slug;
    ctx.session.vpsDoSizeLabel = found.label;
    await renderDoCheckout(ctx);
  });

  bot.callbackQuery("vps:do:toggle-chrome", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (ctx.session.vpsDoOsFamily !== "windows") return;
    ctx.session.vpsInstallChrome = ctx.session.vpsInstallChrome !== true;
    await renderDoCheckout(ctx);
  });

  const createDoOrderAndStart = async (
    ctx: AdminContext,
    payMethod: "balance" | "qris" | "free",
  ): Promise<void> => {
    if (!ctx.from) return;
    if (!(await isDoBuyerEnabled())) {
      clearVpsSession(ctx);
      await ctx.reply(DO_BUYER_DISABLED_MESSAGE);
      return;
    }
    const telegramId = String(ctx.from.id);
    const osFamily = ctx.session.vpsDoOsFamily;
    const region = ctx.session.vpsDoRegion;
    const regionName = ctx.session.vpsDoRegionName ?? region ?? "";
    const size = ctx.session.vpsDoSize;
    const sizeLabel = ctx.session.vpsDoSizeLabel ?? size ?? "";
    const doImageSlug = ctx.session.vpsDoImageSlug;
    const doImageName = ctx.session.vpsDoImageName ?? doImageSlug ?? "";
    const accountId = ctx.session.vpsDoAccountId;

    if (!osFamily || !region || !size || !doImageSlug) {
      return void await ctx.reply("❌ Sesi DigitalOcean tidak lengkap. Mulai ulang.");
    }

    const tokenEntry = doTokenVault.get(telegramId, "draft");
    if (!tokenEntry) {
      ctx.session.vpsAction = "do_token";
      return void await ctx.reply("⚠️ Sesi token sementara habis. Kirim ulang token DigitalOcean Anda.");
    }

    const user = await UserModel.findOne({ telegramId }).lean();
    if (!user) return void await ctx.reply("Akun tidak ditemukan.");

    const winImage = osFamily === "windows" && ctx.session.vpsImageId
      ? await VpsImageModel.findOne({ _id: ctx.session.vpsImageId, isActive: true }).lean<VpsImageRecord>()
      : null;
    if (osFamily === "windows" && !winImage) {
      clearVpsSession(ctx);
      return void await ctx.reply("❌ Image Windows tidak tersedia lagi.");
    }

    const { price, wallpaperUrl } = await resolveDoOrderPrice(winImage);
    const displayImageName = osFamily === "windows" && winImage ? winImage.name : doImageName;

    if (payMethod === "free") {
      const freeAccess = await getActiveVpsFreeAccess(telegramId);
      if (!freeAccess) {
        return void await ctx.reply(
          "⚠️ Free akses VPS Installer Anda sudah berakhir. Lanjutkan dengan Saldo atau QRIS.",
          { reply_markup: doCheckoutKeyboard(ctx, false) },
        );
      }
    }

    if (payMethod === "balance") {
      if (user.balance < price) {
        return void await ctx.reply(
          `💰 Saldo tidak cukup.\nHarga: <b>Rp${price.toLocaleString("id-ID")}</b>\nSaldo: <b>Rp${user.balance.toLocaleString("id-ID")}</b>\n\nBayar via QRIS atau topup saldo dulu:`,
          {
            parse_mode: "HTML",
            reply_markup: new InlineKeyboard()
              .text("📱 Bayar QRIS", "vps:do:pay-qris")
              .text("💳 Topup Saldo", "menu_topup"),
          },
        );
      }
    }

    if (payMethod === "qris" && !gateway) {
      return void await ctx.reply("⚠️ Pembayaran QRIS belum diaktifkan di server bot.");
    }

    const orderNumber =
      (payMethod === "free" ? "VPS-DO-FREE-" : "VPS-DO-") +
      randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase();

    if (payMethod === "balance") {
      const charged = await chargeVpsBalance(telegramId, price, orderNumber);
      if (!charged) {
        return void await ctx.reply("Saldo berubah saat proses pembayaran. Silakan coba lagi.");
      }
    }

    const orderPrice = payMethod === "free" ? 0 : price;
    const isImmediate = payMethod === "balance" || payMethod === "free";

    let order: VpsInstallOrderRecord;
    try {
      order = (await VpsInstallOrderModel.create({
        orderNumber,
        userId: user._id,
        provisionMode: "DIGITALOCEAN",
        osFamily,
        ...(winImage ? { imageId: winImage._id } : {}),
        imageName: displayImageName,
        imageUrl: "",
        firmware: "auto",
        price: orderPrice,
        installChrome: osFamily === "windows" && ctx.session.vpsInstallChrome === true,
        sshHost: "",
        sshPort: 22,
        sshUsername: "root",
        doRegion: region,
        doRegionName: regionName,
        doSize: size,
        doSizeLabel: sizeLabel,
        doImageSlug,
        doAccountId: accountId ?? tokenEntry.accountId,
        status: isImmediate ? "PAID" : "PENDING_PAYMENT",
        currentStep: isImmediate ? "queued" : "waiting_payment",
        progress: isImmediate ? 1 : 0,
        wallpaperUrl,
        paymentReference: orderNumber,
        ...(isImmediate ? { paidAt: new Date() } : {}),
        logs: [],
      })) as unknown as VpsInstallOrderRecord;
    } catch {
      if (payMethod === "balance") {
        await refundVpsBalance(telegramId, price, orderNumber + ":create-failed");
      }
      return void await ctx.reply("❌ Order gagal dibuat. Pembayaran (jika ada) dikembalikan ke saldo.");
    }

    const orderId = String(order._id);
    // Move ephemeral DO token from "draft" -> orderId BEFORE clearing session.
    doTokenVault.promote(telegramId, "draft", orderId);

    if (payMethod === "qris" && gateway) {
      let activeMerchantId: string;
      try {
        activeMerchantId = await gateway.getActiveMerchantId();
      } catch (error: unknown) {
        doTokenVault.delete(telegramId, orderId);
        await VpsInstallOrderModel.updateOne({ _id: order._id }, { $set: { status: "CANCELLED", currentStep: "qris_failed" } });
        return void await ctx.reply("❌ " + (error instanceof Error ? error.message : String(error)));
      }

      const existingPending = await PaymentModel.find({
        status: "PENDING",
        expiresAt: { $gt: new Date() },
      }).select("amount").lean();
      const amount = allocateUniqueAmount(price, new Set(existingPending.map((p) => p.amount)));
      const uniqueCode = amount - price;

      let invoice: Awaited<ReturnType<DynamicGoBizGateway["createInvoice"]>>;
      try {
        invoice = await gateway.createInvoice({ amount, reference: orderNumber });
      } catch (error: unknown) {
        doTokenVault.delete(telegramId, orderId);
        await VpsInstallOrderModel.updateOne({ _id: order._id }, { $set: { status: "CANCELLED", currentStep: "qris_failed" } });
        return void await ctx.reply("❌ Gagal membuat QRIS: " + (error instanceof Error ? error.message : String(error)));
      }

      const payment = await PaymentModel.create({
        orderId: order._id,
        vpsOrderId: order._id,
        kind: "VPS",
        telegramId,
        provider: "gobiz",
        providerReference: orderNumber,
        merchantId: activeMerchantId,
        amount,
        baseAmount: price,
        uniqueCode,
        status: "PENDING",
        expiresAt: invoice.expiresAt,
        qrisPayload: invoice.payload,
        qrisImage: invoice.imageDataUri,
      });

      clearVpsSession(ctx);

      const caption =
        "📱 <b>PEMBAYARAN VPS DIGITALOCEAN VIA QRIS</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━\n\n" +
        "🧾 Order: <code>" + orderNumber + "</code>\n" +
        (osFamily === "windows" ? "🪟" : "🐧") + " OS: <b>" + escapeHtml(displayImageName) + "</b>\n" +
        "🌍 Region: <b>" + escapeHtml(regionName) + "</b>\n" +
        "⚙️ Spek: <b>" + escapeHtml(sizeLabel) + "</b>\n" +
        "💵 Harga: Rp" + price.toLocaleString("id-ID") + "\n" +
        "🔢 Kode Unik: +Rp" + uniqueCode.toLocaleString("id-ID") + "\n" +
        "━━━━━━━━━━━━━━━━━━━━\n" +
        "💳 <b>TOTAL TRANSFER: <code>Rp" + amount.toLocaleString("id-ID") + "</code></b>\n" +
        "━━━━━━━━━━━━━━━━━━━━\n\n" +
        "⚠️ Transfer dengan nominal <b>TEPAT Rp" + amount.toLocaleString("id-ID") + "</b>.\n" +
        "<i>Kelebihan kode unik (+Rp" + uniqueCode.toLocaleString("id-ID") + ") otomatis masuk ke saldo akun Anda.</i>\n" +
        "⏱ Berlaku sampai: " + invoice.expiresAt.toLocaleString("id-ID") + "\n\n" +
        "🚀 Begitu terbayar, droplet DO langsung dibuat otomatis!";

      await ctx.replyWithPhoto(
        new InputFile(Buffer.from(invoice.imageDataUri.split(",")[1] ?? "", "base64"), "vps-do-qris.png"),
        {
          caption,
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard()
            .text("✅ Saya Sudah Bayar", "vps:check-qris:" + String(payment._id))
            .row()
            .text("❌ Batal", "vps:cancel-qris:" + String(payment._id)),
        },
      );
      return;
    }

    // Immediate queue (balance or free access)
    try {
      await queue.add(
        "vps-install",
        { vpsInstallOrderId: orderId },
        { jobId: createVpsJobId(orderId), attempts: 1, removeOnComplete: true },
      );
    } catch (error: unknown) {
      logger.error({ err: error, orderId, queue: "vps-install" }, "Failed to enqueue DO VPS job");
      doTokenVault.delete(telegramId, orderId);
      if (payMethod === "balance") {
        await refundVpsBalance(telegramId, price, orderNumber + ":queue-failed");
      }
      await VpsInstallOrderModel.updateOne(
        { _id: order._id },
        {
          $set: {
            status: payMethod === "balance" ? "REFUNDED" : "FAILED",
            currentStep: "queue_failed",
            failureReason: error instanceof Error ? error.message : String(error),
          },
        },
      );
      clearVpsSession(ctx);
      return void await ctx.reply("❌ Queue gagal. Pembayaran (jika ada) dikembalikan ke saldo.");
    }

    clearVpsSession(ctx);
    const header = payMethod === "free"
      ? "🎁 <b>Free akses terverifikasi (Rp0).</b>"
      : "💳 <b>Pembayaran berhasil.</b>";
    await ctx.reply(
      `${header}\n\n` +
      `🧾 Order: <code>${orderNumber}</code>\n` +
      `☁️ Membuat droplet DigitalOcean (${escapeHtml(regionName)} · ${escapeHtml(sizeLabel)})...\n` +
      `Progress akan dikirim otomatis ke sini.`,
      { parse_mode: "HTML" },
    );
  };

  bot.callbackQuery("vps:do:pay", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Memproses pembayaran..." });
    await createDoOrderAndStart(ctx, "balance");
  });

  bot.callbackQuery("vps:do:pay-qris", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Menyiapkan QRIS..." });
    await createDoOrderAndStart(ctx, "qris");
  });

  bot.callbackQuery("vps:do:pay-free", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Memverifikasi free akses..." });
    await createDoOrderAndStart(ctx, "free");
  });

  bot.callbackQuery(/^vps:do:retry-token:([a-f\d]{24})$/i, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!ctx.from) return;
    const orderId = ctx.match[1] ?? "";
    const order = await VpsInstallOrderModel.findById(orderId).lean();
    const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
    if (!order || !user || String(order.userId) !== String(user._id) || order.status !== "NEEDS_DO_TOKEN") {
      return void await ctx.reply("❌ Order ini sudah tidak menunggu token DigitalOcean.");
    }
    ctx.session.vpsAction = "do_retry_token";
    ctx.session.vpsDoRetryOrderId = orderId;
    await ctx.reply(
      `🔑 <b>KIRIM ULANG TOKEN DIGITALOCEAN</b>\n\n` +
      `🧾 Order: <code>${order.orderNumber}</code>\n\n` +
      `Kirim ulang token dari akun DigitalOcean yang sama. Pesan Anda akan dihapus otomatis & token tidak disimpan ke database.`,
      {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard()
          .text("💰 Refund ke Saldo", "vps:refund:" + orderId)
          .text("❌ Batal", "vps:cancel"),
      },
    );
  });
}
