import { randomUUID } from "node:crypto";
import { logger } from "../../shared/logger.js";
import { Bot, InlineKeyboard, InputFile } from "grammy";
import { PaymentModel, VpsImageModel, VpsInstallOrderModel, UserModel } from "../../database/models/index.js";
import type { VpsImageRecord, VpsInstallOrderRecord } from "../../database/models/index.js";
import type { AdminContext } from "../../modules/admin/panel.js";
import { loadConfig } from "../../config/env.js";
import type { DynamicGoBizGateway } from "../../modules/payments/settings.js";
import { allocateUniqueAmount } from "../../modules/payments/settlement.js";
import { applyVpsQrisSettlement } from "../../modules/payments/apply-settlement.js";
import { encryptSecret } from "../../vps/crypto.js";
import { checkImageCompatibility, imageForFirmware, preflightVps, type VpsPreflight } from "../../vps/installer.js";
import { validateSshPrivateKey } from "../../vps/ssh.js";
import { refundVpsBalance, chargeVpsBalance } from "../../vps/wallet.js";
import type { Queue } from "bullmq";
import type { QueuePayload } from "../../workers/queues/index.js";
import { clearVpsSession } from "./input.js";
import { formatVpsPreflight } from "./ui.js";
import { loadVpsInstallerSettings, resolveVpsInstallerPrice, resolveVpsWallpaperUrl } from "../../vps/settings.js";
import { formatAverageDurationLabel, formatVpsCatalogAverages } from "../../vps/installStats.js";
import { formatFreeAccessExpiry, getActiveVpsFreeAccess } from "../../vps/freeAccess.js";
import { doTokenVault } from "../../vps/doTokenVault.js";
import { handleDoTokenTextInput, registerDoVpsHandlers } from "./doFlow.js";

export function createVpsJobId(orderId: string): string {
  // A completed BullMQ job may still exist under its old ID. Each explicit
  // user retry gets a fresh ID so a corrected credential set is actually queued.
  return "vps-" + orderId + "-" + randomUUID().slice(0, 8);
}

function hasVpsCredentials(session: AdminContext["session"]): boolean {
  return session.vpsPrivateKey !== undefined || session.vpsPassword !== undefined;
}

function buildEncryptedSshFields(session: AdminContext["session"]): {
  set: {
    sshPasswordEncrypted?: string;
    sshPrivateKeyEncrypted?: string;
    sshPassphraseEncrypted?: string;
  };
  unset: Record<string, "">;
} {
  if (session.vpsPrivateKey) {
    const set: { sshPrivateKeyEncrypted: string; sshPassphraseEncrypted?: string } = {
      sshPrivateKeyEncrypted: encryptSecret(session.vpsPrivateKey),
    };
    const unset: Record<string, ""> = { sshPasswordEncrypted: "" };
    if (session.vpsPassphrase) {
      set.sshPassphraseEncrypted = encryptSecret(session.vpsPassphrase);
    } else {
      unset.sshPassphraseEncrypted = "";
    }
    return { set, unset };
  }
  const set: { sshPasswordEncrypted?: string } = {};
  const unset: Record<string, ""> = {
    sshPrivateKeyEncrypted: "",
    sshPassphraseEncrypted: "",
  };
  if (session.vpsPassword) {
    set.sshPasswordEncrypted = encryptSecret(session.vpsPassword);
  } else {
    unset.sshPasswordEncrypted = "";
  }
  return { set, unset };
}

function authMethodKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("🔑 Password SSH", "vps:auth:password")
    .text("🗝️ SSH Private Key", "vps:auth:key")
    .row()
    .text("❌ Batal", "vps:cancel");
}

async function preflightCurrent(ctx: AdminContext): Promise<{ image: VpsImageRecord; preflight: VpsPreflight } | null> {
  const imageId = ctx.session.vpsImageId;
  const host = ctx.session.vpsHost;
  if (!imageId || !host || !ctx.session.vpsUsername || !hasVpsCredentials(ctx.session)) return null;
  const image = await VpsImageModel.findOne({ _id: imageId, isActive: true }).lean<VpsImageRecord>();
  if (!image) {
    await ctx.reply("Image tidak tersedia.");
    clearVpsSession(ctx);
    return null;
  }
  const preflight = await preflightVps({
    host,
    port: ctx.session.vpsPort ?? 22,
    username: ctx.session.vpsUsername,
    ...(ctx.session.vpsPrivateKey
      ? {
          privateKey: ctx.session.vpsPrivateKey,
          ...(ctx.session.vpsPassphrase ? { passphrase: ctx.session.vpsPassphrase } : {}),
        }
      : { password: ctx.session.vpsPassword }),
  });
  return { image, preflight };
}

function optionsKeyboard(orderId?: string): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text("🪟 Ganti Image", "vps:change-image")
    .text("🖥️ Ganti VPS", "vps:change-vps")
    .row();
  if (orderId) kb.text("💰 Refund ke Saldo", "vps:refund:" + orderId).row();
  kb.text("❌ Batal", "vps:cancel");
  return kb;
}

function checkoutKeyboard(ctx: AdminContext, hasFreeAccess = false): InlineKeyboard {
  const selected = (ctx.session as AdminContext["session"] & { vpsInstallChrome?: boolean }).vpsInstallChrome === true;
  const kb = new InlineKeyboard()
    .text(selected ? "✅ Chrome (Gratis)" : "➕ Chrome (Gratis)", "vps:toggle-chrome")
    .row();
  if (hasFreeAccess) {
    kb.text("🎁 Install Gratis (Free Akses)", "vps:pay-free").row();
  } else {
    kb.text("💳 Bayar Saldo", "vps:pay")
      .text("📱 Bayar QRIS", "vps:pay-qris")
      .row();
  }
  return kb
    .text("🪟 Ganti Image", "vps:change-image")
    .text("🖥️ Ganti VPS", "vps:change-vps");
}

export function registerVpsUser(bot: Bot<AdminContext>, queue: Queue<QueuePayload>, gateway?: DynamicGoBizGateway): void {
  registerDoVpsHandlers(bot, queue, createVpsJobId, gateway);

  bot.command("vps", async (ctx) => {
    await showVpsCatalog(ctx);
  });

  bot.callbackQuery("vps:catalog", async (ctx) => {
    await ctx.answerCallbackQuery();
    await showVpsCatalog(ctx);
  });

  bot.callbackQuery("vps:mode:manual", async (ctx) => {
    await ctx.answerCallbackQuery();
    await showManualVpsCatalog(ctx);
  });

  bot.callbackQuery(/^vps:image:([a-f\d]{24})$/i, async (ctx) => {
    await ctx.answerCallbackQuery();
    const image = await VpsImageModel.findOne({ _id: ctx.match[1], isActive: true }).lean();
    if (!image) return void await ctx.reply("Image tidak tersedia.");
    const [settings, freeAccess] = await Promise.all([
      loadVpsInstallerSettings(),
      ctx.from ? getActiveVpsFreeAccess(String(ctx.from.id)) : Promise.resolve(null),
    ]);
    const installerPrice = resolveVpsInstallerPrice(image.price, settings.globalPrice);
    const priceLine = freeAccess
      ? "💰 Harga: <s>Rp" + installerPrice.toLocaleString("id-ID") + "</s> <b>GRATIS (Free Akses)</b>\n🎁 Berlaku: " + formatFreeAccessExpiry(freeAccess.expiresAt) + "\n"
      : "💰 Harga: <b>Rp" + installerPrice.toLocaleString("id-ID") + "</b>\n";
    await ctx.reply(
      "🖥️ <b>" + image.name + "</b>\n\n" +
      (image.description ? image.description + "\n\n" : "") +
      priceLine +
      "💾 Storage: " + image.minStorageGB + " GB\n" +
      "🧠 RAM: " + image.minRamGB + " GB\n" +
      "⚙️ CPU: " + image.minCpuCores + " core\n" +
      "⏱️ Rata-rata selesai: <b>" + formatAverageDurationLabel(image.avgInstallDurationMs, image.installDurationCount) + "</b>\n\n" +
      "Boot mode akan dideteksi otomatis dari VPS.",
      { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("🚀 Mulai Install", "vps:start:" + image._id).row().text("⬅️ Images", "vps:catalog") },
    );
  });

  bot.callbackQuery(/^vps:start:([a-f\d]{24})$/i, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.vpsImageId = ctx.match[1];
    (ctx.session as AdminContext["session"] & { vpsInstallChrome?: boolean }).vpsInstallChrome = false;

    // Saat user mengganti image, reuse koneksi VPS yang sudah diisi sebelumnya.
    if (ctx.session.vpsHost && ctx.session.vpsUsername && hasVpsCredentials(ctx.session)) {
      ctx.session.vpsAction = undefined;
      await ctx.reply("🔍 Mengecek image baru dengan koneksi VPS yang sama...");
      try {
        const result = await preflightCurrent(ctx);
        if (!result) return;
        const failures = checkImageCompatibility(result.image, result.preflight);
        const freeAccess = ctx.from ? await getActiveVpsFreeAccess(String(ctx.from.id)) : null;
        await ctx.reply(formatVpsPreflight(result.image, result.preflight, failures), {
          parse_mode: "HTML",
          reply_markup: failures.length
            ? optionsKeyboard(ctx.session.vpsOrderId)
            : checkoutKeyboard(ctx, Boolean(freeAccess)),
        });
      } catch (error: unknown) {
        ctx.session.vpsAction = "choose_ip";
        await ctx.reply(
          "⛔ <b>SSH/PREFLIGHT GAGAL</b>\n\n" +
          (error instanceof Error ? error.message : String(error)) +
          "\n\nTidak ada instalasi yang dijalankan. Perbaiki koneksi atau ganti VPS secara manual.",
          {
            parse_mode: "HTML",
            reply_markup: new InlineKeyboard().text("🔄 Ganti IP / Port SSH", "vps:change-vps").text("❌ Batal", "vps:cancel"),
          },
        );
      }
      return;
    }

    ctx.session.vpsAction = "choose_ip";
    await ctx.reply("🔐 <b>VPS CONNECTION</b>\n\nKirim IP/hostname VPS.\nContoh: <code>123.123.123.123</code>", { parse_mode: "HTML" });
  });

  bot.callbackQuery(/^vps:change-vps:([a-f\d]{24})$/i, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!ctx.from) return;
    const order = await VpsInstallOrderModel.findById(ctx.match[1]).lean();
    const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
    if (!order || !user || String(order.userId) !== String(user._id) || order.status !== "PREFLIGHT_FAILED") {
      return void await ctx.reply("Order installer tidak tersedia untuk diganti.");
    }
    ctx.session.vpsOrderId = String(order._id);
    ctx.session.vpsImageId = String(order.imageId);
    (ctx.session as AdminContext["session"] & { vpsInstallChrome?: boolean }).vpsInstallChrome = order.installChrome === true;
    ctx.session.vpsHost = undefined;
    ctx.session.vpsPort = undefined;
    ctx.session.vpsUsername = undefined;
    ctx.session.vpsAuthMethod = undefined;
    ctx.session.vpsPassword = undefined;
    ctx.session.vpsPrivateKey = undefined;
    ctx.session.vpsPassphrase = undefined;
    ctx.session.vpsAction = "choose_ip";
    await ctx.reply("🖥️ <b>GANTI VPS</b>\n\nKirim IP/hostname VPS baru.", { parse_mode: "HTML" });
  });

  bot.callbackQuery("vps:change-vps", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!ctx.session.vpsImageId) return void await ctx.reply("Sesi installer tidak ditemukan.");
    ctx.session.vpsAction = "choose_ip";
    await ctx.reply("🖥️ Ganti VPS\n\nKirim IP/hostname VPS baru.");
  });

  bot.callbackQuery(/^vps:retry-creds:([a-f\d]{24})$/i, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!ctx.from) return;
    const order = await VpsInstallOrderModel.findById(ctx.match[1]).lean();
    const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
    if (!order || !user || String(order.userId) !== String(user._id)) {
      return void await ctx.reply("Order installer tidak ditemukan atau bukan milik akun Anda.");
    }
    if (order.status !== "PREFLIGHT_FAILED") {
      return void await ctx.reply("Order ini sudah tidak menunggu perubahan kredensial.");
    }
    ctx.session.vpsOrderId = String(order._id);
    ctx.session.vpsImageId = String(order.imageId);
    (ctx.session as AdminContext["session"] & { vpsInstallChrome?: boolean }).vpsInstallChrome = order.installChrome === true;
    ctx.session.vpsHost = undefined;
    ctx.session.vpsPort = undefined;
    ctx.session.vpsUsername = undefined;
    ctx.session.vpsAuthMethod = undefined;
    ctx.session.vpsPassword = undefined;
    ctx.session.vpsPrivateKey = undefined;
    ctx.session.vpsPassphrase = undefined;
    ctx.session.vpsAction = "choose_ip";
    await ctx.reply("🔄 <b>GANTI VPS / KREDENSIAL</b>\n\nKirim IP/hostname VPS baru.", { parse_mode: "HTML" });
  });

  bot.callbackQuery("vps:change-image", async (ctx) => {
    await ctx.answerCallbackQuery();
    const orderId = ctx.session.vpsOrderId;
    if (orderId) {
      const kb = new InlineKeyboard();
      const [images, settings] = await Promise.all([
        VpsImageModel.find({ isActive: true }).sort({ category: 1, name: 1 }).lean(),
        loadVpsInstallerSettings(),
      ]);
      for (const image of images) {
        const price = resolveVpsInstallerPrice(image.price, settings.globalPrice);
        kb.text(image.name + " · Rp" + price.toLocaleString("id-ID"), "vps:swap-image:" + image._id).row();
      }
      kb.text("💰 Refund ke Saldo", "vps:refund:" + orderId).row().text("❌ Batal", "vps:cancel");
      await ctx.reply("🪟 <b>GANTI IMAGE</b>\n\nPembayaran order tetap dipakai. Pilih image pengganti:", { parse_mode: "HTML", reply_markup: kb });
      return;
    }
    await showVpsCatalog(ctx);
  });

  bot.callbackQuery(/^vps:swap-image:([a-f\d]{24})$/i, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Memeriksa image..." });
    if (!ctx.from || !ctx.session.vpsOrderId) return void await ctx.reply("Order installer tidak ditemukan.");
    const order = await VpsInstallOrderModel.findById(ctx.session.vpsOrderId).lean();
    const image = await VpsImageModel.findOne({ _id: ctx.match[1], isActive: true }).lean();
    if (!order || order.status !== "PREFLIGHT_FAILED" || !image) return void await ctx.reply("Order/image tidak tersedia.");
    if (String(order.userId) !== String((await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean())?._id)) return void await ctx.reply("Akses order ditolak.");
    ctx.session.vpsImageId = String(image._id);
    try {
      const result = await preflightCurrent(ctx);
      if (!result) return;
      const failures = checkImageCompatibility(image, result.preflight);
      if (failures.length) {
        await ctx.reply(formatVpsPreflight(image, result.preflight, failures), { parse_mode: "HTML", reply_markup: optionsKeyboard(String(order._id)) });
        return;
      }
      const settings = await loadVpsInstallerSettings();
      const newPrice = resolveVpsInstallerPrice(image.price, settings.globalPrice);
      const diff = newPrice - order.price;
      if (diff > 0) {
        const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).lean();
        if (!user || user.balance < diff || !(await chargeVpsBalance(user.telegramId, diff, order.orderNumber + ":upgrade:" + image._id))) {
          return void await ctx.reply("Saldo tidak cukup untuk upgrade image. Tambahkan saldo atau pilih image lain.");
        }
      } else if (diff < 0) {
        await refundVpsBalance(String(ctx.from.id), -diff, order.orderNumber + ":downgrade:" + image._id);
      }
      const updated = await VpsInstallOrderModel.findByIdAndUpdate(order._id, {
        $set: {
          imageId: image._id,
          imageName: image.name,
          imageUrl: imageForFirmware(image, result.preflight.firmware),
          firmware: result.preflight.firmware,
          price: newPrice,
          wallpaperUrl: resolveVpsWallpaperUrl(settings.globalWallpaperUrl, image.wallpaperUrl) ?? "",
          installChrome: order.installChrome === true,
          status: "PAID",
          currentStep: "queued",
          progress: 1,
          failureReason: undefined,
          logs: [],
        },
      }, { new: true });
      if (!updated) return;
      await queue.add("vps-install", { vpsInstallOrderId: String(order._id) }, { jobId: createVpsJobId(String(order._id)), attempts: 1, removeOnComplete: true });
      clearVpsSession(ctx);
      await ctx.reply("✅ Image diganti. Pembayaran disesuaikan dengan harga image baru. Instalasi dimulai.");
    } catch (error: unknown) {
      await ctx.reply(
        "⛔ <b>SSH/PREFLIGHT GAGAL</b>\n\n" +
        (error instanceof Error ? error.message : String(error)) +
        "\n\nImage tidak diganti dan proses install tidak dimulai.",
        {
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard()
            .text("🖥️ Ganti VPS", "vps:change-vps:" + String(order._id))
            .text("💰 Refund", "vps:refund:" + String(order._id)),
        },
      );
    }
  });

  bot.callbackQuery(/^vps:refund:([a-f\d]{24})$/i, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Memproses refund..." });
    const order = await VpsInstallOrderModel.findById(ctx.match[1]).lean();
    if (!order || !ctx.from || order.status === "REFUNDED" || order.status === "INSTALLING" || order.status === "READY") {
      return void await ctx.reply("Refund tidak tersedia untuk order ini.");
    }
    const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).lean();
    if (!user || String(order.userId) !== String(user._id)) return void await ctx.reply("Order bukan milik akun Anda.");
    if (order.price <= 0) {
      await VpsInstallOrderModel.updateOne(
        { _id: order._id, status: { $in: ["PAID", "PREFLIGHT_FAILED", "NEEDS_DO_TOKEN"] } },
        { $set: { status: "CANCELLED", currentStep: "cancelled", progress: 0 } },
      );
      doTokenVault.delete(user.telegramId, String(order._id));
      clearVpsSession(ctx);
      return void await ctx.reply("✅ Order free akses dibatalkan (tidak ada saldo yang dipotong).", { reply_markup: new InlineKeyboard().text("🖥️ VPS Installer", "vps:catalog") });
    }
    const refunded = await refundVpsBalance(user.telegramId, order.price, order.orderNumber + ":refund");
    if (!refunded) return void await ctx.reply("Refund sudah diproses atau gagal diproses.");
    await VpsInstallOrderModel.updateOne(
      { _id: order._id, status: { $in: ["PAID", "PREFLIGHT_FAILED", "NEEDS_DO_TOKEN"] } },
      { $set: { status: "REFUNDED", currentStep: "refunded", progress: 0 } },
    );
    doTokenVault.delete(user.telegramId, String(order._id));
    clearVpsSession(ctx);
    await ctx.reply("💰 <b>REFUND BERHASIL</b>\n\nRp" + order.price.toLocaleString("id-ID") + " dikembalikan ke saldo bot Anda.", { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("🖥️ VPS Installer", "vps:catalog") });
  });

  bot.callbackQuery("vps:cancel", async (ctx) => {
    await ctx.answerCallbackQuery();
    clearVpsSession(ctx);
    await ctx.reply("❌ VPS installer dibatalkan.");
  });

  const runPreflightAfterCredentials = async (ctx: AdminContext): Promise<void> => {
    ctx.session.vpsAction = undefined;
    await ctx.reply("🔍 Menguji SSH dan melakukan preflight VPS...");
    try {
      const result = await preflightCurrent(ctx);
      if (!result) return;
      const failures = checkImageCompatibility(result.image, result.preflight);
      if (ctx.session.vpsOrderId) {
        if (failures.length) {
          await ctx.reply(formatVpsPreflight(result.image, result.preflight, failures), { parse_mode: "HTML", reply_markup: optionsKeyboard(ctx.session.vpsOrderId) });
          return;
        }
        const order = await VpsInstallOrderModel.findById(ctx.session.vpsOrderId).lean();
        if (!order || order.status !== "PREFLIGHT_FAILED") {
          clearVpsSession(ctx);
          await ctx.reply("Order installer tidak lagi menunggu perubahan VPS.");
          return;
        }
        const encryptedSsh = buildEncryptedSshFields(ctx.session);
        await VpsInstallOrderModel.updateOne(
          { _id: order._id },
          {
            $set: {
              sshHost: ctx.session.vpsHost,
              sshPort: ctx.session.vpsPort ?? 22,
              sshUsername: ctx.session.vpsUsername,
              ...encryptedSsh.set,
              imageUrl: imageForFirmware(result.image, result.preflight.firmware),
              firmware: result.preflight.firmware,
              status: "PAID",
              currentStep: "queued",
              progress: 1,
              failureReason: undefined,
              logs: [],
            },
            ...(Object.keys(encryptedSsh.unset).length ? { $unset: encryptedSsh.unset } : {}),
          },
        );
        await queue.add("vps-install", { vpsInstallOrderId: String(order._id) }, { jobId: createVpsJobId(String(order._id)), attempts: 1, removeOnComplete: true });
        clearVpsSession(ctx);
        await ctx.reply("✅ VPS diganti. Image tetap. Instalasi dimulai.");
        return;
      }
      const freeAccess = ctx.from ? await getActiveVpsFreeAccess(String(ctx.from.id)) : null;
      await ctx.reply(formatVpsPreflight(result.image, result.preflight, failures), {
        parse_mode: "HTML",
        reply_markup: failures.length ? optionsKeyboard() : checkoutKeyboard(ctx, Boolean(freeAccess)),
      });
    } catch (error: unknown) {
      ctx.session.vpsAction = "choose_ip";
      await ctx.reply(
        "⛔ <b>SSH/PREFLIGHT GAGAL</b>\n\n" +
        (error instanceof Error ? error.message : String(error)) +
        "\n\nTidak ada instalasi atau perubahan disk yang dijalankan. Bot tidak akan mengulang koneksi otomatis. Ganti IP/port atau batalkan.",
        {
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard().text("🔄 Ganti IP / Port SSH", "vps:change-vps").text("❌ Batal", "vps:cancel"),
        },
      );
    }
  };

  const handlePrivateKeySubmission = async (ctx: AdminContext, rawKey: string): Promise<void> => {
    if (!ctx.session.vpsHost || !ctx.session.vpsUsername || !ctx.session.vpsImageId) {
      await ctx.reply("❌ Sesi VPS tidak lengkap. Mulai ulang installer.");
      clearVpsSession(ctx);
      return;
    }
    const validation = validateSshPrivateKey(rawKey);
    if (!validation.ok) {
      await ctx.reply("❌ " + validation.error);
      return;
    }
    ctx.session.vpsAuthMethod = "key";
    ctx.session.vpsPassword = undefined;
    ctx.session.vpsPrivateKey = validation.key;
    ctx.session.vpsPassphrase = undefined;
    if (validation.encrypted) {
      ctx.session.vpsAction = "choose_passphrase";
      await ctx.reply("🔐 Private key ini dilindungi passphrase.\n\nKirim passphrase SSH key Anda (akan dienkripsi dan tidak ditampilkan di log).");
      return;
    }
    await runPreflightAfterCredentials(ctx);
  };

  bot.callbackQuery("vps:auth:password", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!ctx.session.vpsHost || !ctx.session.vpsUsername || !ctx.session.vpsImageId) {
      return void await ctx.reply("❌ Sesi VPS tidak lengkap. Mulai ulang installer.");
    }
    ctx.session.vpsAuthMethod = "password";
    ctx.session.vpsPrivateKey = undefined;
    ctx.session.vpsPassphrase = undefined;
    ctx.session.vpsAction = "choose_password";
    await ctx.reply(
      "🔑 <b>Password SSH</b>\n\nPassword akan dienkripsi dan tidak ditampilkan di log.\nKirim password SSH VPS Anda.",
      { parse_mode: "HTML" },
    );
  });

  bot.callbackQuery("vps:auth:key", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!ctx.session.vpsHost || !ctx.session.vpsUsername || !ctx.session.vpsImageId) {
      return void await ctx.reply("❌ Sesi VPS tidak lengkap. Mulai ulang installer.");
    }
    ctx.session.vpsAuthMethod = "key";
    ctx.session.vpsPassword = undefined;
    ctx.session.vpsPrivateKey = undefined;
    ctx.session.vpsPassphrase = undefined;
    ctx.session.vpsAction = "choose_private_key";
    await ctx.reply(
      "🗝️ <b>SSH PRIVATE KEY</b>\n\n" +
      "Kirim private key SSH Anda (cocok untuk UpCloud, AWS, GCP, dll.):\n" +
      "• <b>Paste langsung</b> isi private key, atau\n" +
      "• <b>Upload file</b> key (<code>.pem</code>, <code>.key</code>, <code>id_ed25519</code>, <code>id_rsa</code>)\n\n" +
      "🔒 Private key dienkripsi dan tidak pernah ditampilkan di log.",
      { parse_mode: "HTML" },
    );
  });

  bot.on("message:document", async (ctx, next) => {
    if (ctx.session.vpsAction !== "choose_private_key") return next();
    const doc = ctx.message.document;
    if (!doc) return;
    if (doc.file_size && doc.file_size > 64 * 1024) {
      await ctx.reply("❌ Ukuran file terlalu besar untuk SSH private key (maksimal 64 KB).");
      return;
    }
    try {
      const file = await ctx.api.getFile(doc.file_id);
      if (!file.file_path) throw new Error("Telegram file path tidak tersedia.");
      const config = loadConfig();
      const response = await fetch(
        "https://api.telegram.org/file/bot" + config.BOT_TOKEN + "/" + file.file_path,
        { signal: AbortSignal.timeout(15_000) },
      );
      if (!response.ok) throw new Error("Gagal mengunduh file key (HTTP " + response.status + ").");
      const rawKey = await response.text();
      await handlePrivateKeySubmission(ctx, rawKey);
    } catch (error: unknown) {
      await ctx.reply("❌ Gagal membaca file SSH private key: " + (error instanceof Error ? error.message : String(error)));
    }
  });

  bot.on("message:text", async (ctx, next) => {
    const action = ctx.session.vpsAction;
    if (!action || ctx.message.text.startsWith("/")) return next();
    const input = ctx.message.text.trim();

    if (await handleDoTokenTextInput(ctx, input, queue, createVpsJobId)) {
      return;
    }

    if (action === "choose_ip") {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9.:-]{2,253}$/.test(input)) {
        await ctx.reply("IP/hostname tidak valid.");
        return;
      }
      ctx.session.vpsHost = input;
      ctx.session.vpsAction = "choose_port";
      await ctx.reply("🔌 Port SSH?\nKirim <code>22</code> untuk default.", { parse_mode: "HTML" });
      return;
    }

    if (action === "choose_port") {
      const port = input.toLowerCase() === "default" ? 22 : Number(input);
      if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
        await ctx.reply("Port tidak valid.");
        return;
      }
      ctx.session.vpsPort = port;
      ctx.session.vpsAction = "choose_username";
      await ctx.reply("👤 Username SSH?\nKirim <code>default</code> untuk root.", { parse_mode: "HTML" });
      return;
    }

    if (action === "choose_username") {
      const username = input.toLowerCase() === "default" ? "root" : input;
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(username)) {
        await ctx.reply("Username tidak valid.");
        return;
      }
      ctx.session.vpsUsername = username;
      ctx.session.vpsAction = "choose_auth_method";
      await ctx.reply(
        "🔐 <b>METODE LOGIN SSH</b>\n\n" +
        "Target: <code>" + username + "@" + (ctx.session.vpsHost ?? "") + ":" + (ctx.session.vpsPort ?? 22) + "</code>\n\n" +
        "Pilih metode login SSH (gunakan <b>SSH Private Key</b> untuk provider seperti UpCloud):",
        { parse_mode: "HTML", reply_markup: authMethodKeyboard() },
      );
      return;
    }

    if (action === "choose_auth_method") {
      if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(input)) {
        await handlePrivateKeySubmission(ctx, input);
        return;
      }
      await ctx.reply("Pilih metode login SSH lewat tombol di bawah ini:", { reply_markup: authMethodKeyboard() });
      return;
    }

    if (action === "choose_private_key") {
      await handlePrivateKeySubmission(ctx, input);
      return;
    }

    if (action === "choose_passphrase") {
      if (!ctx.session.vpsHost || !ctx.session.vpsUsername || !ctx.session.vpsImageId || !ctx.session.vpsPrivateKey) {
        await ctx.reply("❌ Sesi VPS tidak lengkap. Mulai ulang installer.");
        clearVpsSession(ctx);
        return;
      }
      ctx.session.vpsPassphrase = input;
      await runPreflightAfterCredentials(ctx);
      return;
    }

    if (action === "choose_password") {
      if (!ctx.session.vpsHost || !ctx.session.vpsUsername || !ctx.session.vpsImageId) {
        await ctx.reply("❌ Sesi VPS tidak lengkap. Mulai ulang installer.");
        clearVpsSession(ctx);
        return;
      }
      ctx.session.vpsAuthMethod = "password";
      ctx.session.vpsPrivateKey = undefined;
      ctx.session.vpsPassphrase = undefined;
      ctx.session.vpsPassword = input.toLowerCase() === "skip" ? "" : input;
      await runPreflightAfterCredentials(ctx);
      return;
    }

    await next();
  });

  bot.callbackQuery("vps:toggle-chrome", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!ctx.session.vpsImageId || !ctx.session.vpsHost || !ctx.session.vpsUsername || !hasVpsCredentials(ctx.session)) {
      return void await ctx.reply("Sesi installer tidak lengkap. Mulai ulang.");
    }
    const session = ctx.session as AdminContext["session"] & { vpsInstallChrome?: boolean };
    session.vpsInstallChrome = session.vpsInstallChrome !== true;
    const freeAccess = ctx.from ? await getActiveVpsFreeAccess(String(ctx.from.id)) : null;
    await ctx.reply(
      session.vpsInstallChrome ? "✅ Chrome dipilih — gratis, tanpa biaya tambahan." : "☑️ Chrome dibatalkan.",
      { reply_markup: checkoutKeyboard(ctx, Boolean(freeAccess)) },
    );
  });

  bot.callbackQuery("vps:pay", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Memvalidasi VPS..." });
    if (!ctx.from || !ctx.session.vpsImageId || !ctx.session.vpsHost || !ctx.session.vpsUsername || !hasVpsCredentials(ctx.session)) return void await ctx.reply("Sesi installer tidak lengkap. Mulai ulang.");
    let result: Awaited<ReturnType<typeof preflightCurrent>>;
    try {
      result = await preflightCurrent(ctx);
    } catch (error: unknown) {
      ctx.session.vpsAction = "choose_ip";
      await ctx.reply(
        "⛔ <b>SSH/PREFLIGHT GAGAL</b>\n\n" +
        (error instanceof Error ? error.message : String(error)) +
        "\n\nPembayaran belum diproses dan instalasi belum dimulai.",
        {
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard().text("🔄 Ganti IP / Port SSH", "vps:change-vps").text("❌ Batal", "vps:cancel"),
        },
      );
      return;
    }
    if (!result) return;
    const failures = checkImageCompatibility(result.image, result.preflight);
    if (failures.length) {
      return void await ctx.reply(formatVpsPreflight(result.image, result.preflight, failures), { parse_mode: "HTML", reply_markup: optionsKeyboard() });
    }

    const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).lean();
    if (!user) return void await ctx.reply("Akun tidak ditemukan.");

    // Re-check SSH and compatibility BEFORE charging. A timeout here must never
    // leave the buyer charged for an install that has not even started.
    let final: Awaited<ReturnType<typeof preflightCurrent>>;
    try {
      final = await preflightCurrent(ctx);
    } catch (error: unknown) {
      ctx.session.vpsAction = "choose_ip";
      await ctx.reply(
        "⛔ <b>FINAL SSH/PREFLIGHT GAGAL</b>\n\n" +
        (error instanceof Error ? error.message : String(error)) +
        "\n\nSaldo belum dipotong. Perbaiki koneksi atau ganti VPS.",
        {
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard().text("🔄 Ganti IP / Port SSH", "vps:change-vps").text("❌ Batal", "vps:cancel"),
        },
      );
      return;
    }
    if (!final) return;
    const finalFailures = checkImageCompatibility(final.image, final.preflight);
    if (finalFailures.length) {
      return void await ctx.reply(formatVpsPreflight(final.image, final.preflight, finalFailures), { parse_mode: "HTML", reply_markup: optionsKeyboard() });
    }
    const installerSettings = await loadVpsInstallerSettings();
    const installerPrice = resolveVpsInstallerPrice(final.image.price, installerSettings.globalPrice);
    const wallpaperUrl = resolveVpsWallpaperUrl(installerSettings.globalWallpaperUrl, final.image.wallpaperUrl);
    if (user.balance < installerPrice) {
      return void await ctx.reply(
        "💰 Saldo tidak cukup.\nHarga install: <b>Rp" + installerPrice.toLocaleString("id-ID") + "</b>\nSaldo: <b>Rp" + user.balance.toLocaleString("id-ID") + "</b>\n\nAnda bisa langsung bayar via QRIS atau topup saldo dulu:",
        {
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard()
            .text("📱 Bayar QRIS", "vps:pay-qris")
            .text("💳 Topup Saldo", "menu_topup"),
        },
      );
    }

    const orderNumber = "VPS-" + randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase();
    const charged = await chargeVpsBalance(user.telegramId, installerPrice, orderNumber);
    if (!charged) return void await ctx.reply("Saldo berubah saat proses pembayaran. Silakan coba lagi.");

    const encryptedSsh = buildEncryptedSshFields(ctx.session);
    let order: VpsInstallOrderRecord;
    try {
      order = (await VpsInstallOrderModel.create({
      orderNumber,
      userId: user._id,
      imageId: final.image._id,
      imageName: final.image.name,
      imageUrl: imageForFirmware(final.image, final.preflight.firmware),
      firmware: final.preflight.firmware,
      price: installerPrice,
      installChrome: (ctx.session as AdminContext["session"] & { vpsInstallChrome?: boolean }).vpsInstallChrome === true,
      sshHost: ctx.session.vpsHost,
      sshPort: ctx.session.vpsPort ?? 22,
      sshUsername: ctx.session.vpsUsername,
      ...encryptedSsh.set,
      status: finalFailures.length ? "PREFLIGHT_FAILED" : "PAID",
      currentStep: finalFailures.length ? "preflight_failed" : "queued",
      progress: finalFailures.length ? 0 : 1,
      wallpaperUrl,
      logs: finalFailures,
      })) as unknown as VpsInstallOrderRecord;
    } catch (error: unknown) {
      await refundVpsBalance(user.telegramId, installerPrice, orderNumber + ":create-failed");
      await ctx.reply("❌ Order gagal dibuat. Pembayaran dikembalikan ke saldo.");
      return;
    }

    if (finalFailures.length) {
      ctx.session.vpsOrderId = String(order._id);
      await ctx.reply(formatVpsPreflight(final.image, final.preflight, finalFailures) + "\n\nPembayaran sudah ditahan. Pilih tindakan:", { parse_mode: "HTML", reply_markup: optionsKeyboard(String(order._id)) });
      return;
    }

    try {
      await queue.add("vps-install", { vpsInstallOrderId: String(order._id) }, { jobId: createVpsJobId(String(order._id)), attempts: 1, removeOnComplete: true });
    } catch (error: unknown) {
      logger.error({ err: error, orderId: String(order._id), queue: "vps-install" }, "Failed to enqueue VPS installer job");
      await refundVpsBalance(user.telegramId, order.price, order.orderNumber + ":queue-failed");
      await VpsInstallOrderModel.updateOne({ _id: order._id }, { $set: { status: "REFUNDED", currentStep: "queue_failed", failureReason: error instanceof Error ? error.message : String(error) } });
      clearVpsSession(ctx);
      await ctx.reply("❌ Queue installer gagal. Pembayaran dikembalikan ke saldo.");
      return;
    }
    clearVpsSession(ctx);
    await ctx.reply("💳 Pembayaran berhasil.\n\n🚀 VPS installation dimulai. Progress akan dikirim otomatis.");
  });

  bot.callbackQuery("vps:pay-qris", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Menyiapkan QRIS..." });
    if (!gateway) {
      return void await ctx.reply("⚠️ Pembayaran QRIS belum diaktifkan di server bot.");
    }
    if (!ctx.from || !ctx.session.vpsImageId || !ctx.session.vpsHost || !ctx.session.vpsUsername || !hasVpsCredentials(ctx.session)) {
      return void await ctx.reply("Sesi installer tidak lengkap. Mulai ulang.");
    }
    let final: Awaited<ReturnType<typeof preflightCurrent>>;
    try {
      final = await preflightCurrent(ctx);
    } catch (error: unknown) {
      ctx.session.vpsAction = "choose_ip";
      await ctx.reply(
        "⛔ <b>SSH/PREFLIGHT GAGAL</b>\n\n" +
        (error instanceof Error ? error.message : String(error)) +
        "\n\nInvoice QRIS belum dibuat. Perbaiki koneksi atau ganti VPS.",
        {
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard().text("🔄 Ganti IP / Port SSH", "vps:change-vps").text("❌ Batal", "vps:cancel"),
        },
      );
      return;
    }
    if (!final) return;
    const failures = checkImageCompatibility(final.image, final.preflight);
    if (failures.length) {
      return void await ctx.reply(formatVpsPreflight(final.image, final.preflight, failures), { parse_mode: "HTML", reply_markup: optionsKeyboard() });
    }

    const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).lean();
    if (!user) return void await ctx.reply("Akun tidak ditemukan.");

    const installerSettings = await loadVpsInstallerSettings();
    const installerPrice = resolveVpsInstallerPrice(final.image.price, installerSettings.globalPrice);
    const wallpaperUrl = resolveVpsWallpaperUrl(installerSettings.globalWallpaperUrl, final.image.wallpaperUrl);

    let activeMerchantId: string;
    try {
      activeMerchantId = await gateway.getActiveMerchantId();
    } catch (error: unknown) {
      return void await ctx.reply("❌ " + (error instanceof Error ? error.message : String(error)));
    }

    const existingPending = await PaymentModel.find({
      status: "PENDING",
      expiresAt: { $gt: new Date() },
    }).select("amount").lean();
    const amount = allocateUniqueAmount(installerPrice, new Set(existingPending.map((p) => p.amount)));
    const uniqueCode = amount - installerPrice;
    const orderNumber = "VPS-" + randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase();

    let invoice: Awaited<ReturnType<DynamicGoBizGateway["createInvoice"]>>;
    try {
      invoice = await gateway.createInvoice({ amount, reference: orderNumber });
    } catch (error: unknown) {
      return void await ctx.reply("❌ Gagal membuat QRIS VPS: " + (error instanceof Error ? error.message : String(error)));
    }

    const encryptedSsh = buildEncryptedSshFields(ctx.session);
    const order = (await VpsInstallOrderModel.create({
      orderNumber,
      userId: user._id,
      imageId: final.image._id,
      imageName: final.image.name,
      imageUrl: imageForFirmware(final.image, final.preflight.firmware),
      firmware: final.preflight.firmware,
      price: installerPrice,
      installChrome: (ctx.session as AdminContext["session"] & { vpsInstallChrome?: boolean }).vpsInstallChrome === true,
      sshHost: ctx.session.vpsHost,
      sshPort: ctx.session.vpsPort ?? 22,
      sshUsername: ctx.session.vpsUsername,
      ...encryptedSsh.set,
      status: "PENDING_PAYMENT",
      currentStep: "waiting_payment",
      progress: 0,
      wallpaperUrl,
      paymentReference: orderNumber,
      logs: [],
    })) as unknown as VpsInstallOrderRecord;

    const payment = await PaymentModel.create({
      orderId: order._id,
      vpsOrderId: order._id,
      kind: "VPS",
      telegramId: user.telegramId,
      provider: "gobiz",
      providerReference: orderNumber,
      merchantId: activeMerchantId,
      amount,
      baseAmount: installerPrice,
      uniqueCode,
      status: "PENDING",
      expiresAt: invoice.expiresAt,
      qrisPayload: invoice.payload,
      qrisImage: invoice.imageDataUri,
    });

    clearVpsSession(ctx);

    const caption =
      "📱 <b>PEMBAYARAN VPS VIA QRIS</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━\n\n" +
      "🧾 Order: <code>" + orderNumber + "</code>\n" +
      "🪟 Image: <b>" + final.image.name + "</b>\n" +
      "🖥️ Target: <code>" + order.sshHost + "</code>\n" +
      "💵 Harga: Rp" + installerPrice.toLocaleString("id-ID") + "\n" +
      "🔢 Kode Unik: +Rp" + uniqueCode.toLocaleString("id-ID") + "\n" +
      "━━━━━━━━━━━━━━━━━━━━\n" +
      "💳 <b>TOTAL TRANSFER: <code>Rp" + amount.toLocaleString("id-ID") + "</code></b>\n" +
      "━━━━━━━━━━━━━━━━━━━━\n\n" +
      "⚠️ Transfer dengan nominal <b>TEPAT Rp" + amount.toLocaleString("id-ID") + "</b>.\n" +
      "<i>Kelebihan kode unik (+Rp" + uniqueCode.toLocaleString("id-ID") + ") otomatis masuk ke saldo akun Anda.</i>\n" +
      "⏱ Berlaku sampai: " + invoice.expiresAt.toLocaleString("id-ID") + "\n\n" +
      "🚀 Begitu terbayar, instalasi Windows langsung dimulai otomatis!";

    await ctx.replyWithPhoto(
      new InputFile(Buffer.from(invoice.imageDataUri.split(",")[1] ?? "", "base64"), "vps-qris.png"),
      {
        caption,
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard()
          .text("✅ Saya Sudah Bayar", "vps:check-qris:" + String(payment._id))
          .row()
          .text("❌ Batal", "vps:cancel-qris:" + String(payment._id)),
      },
    );
  });

  bot.callbackQuery(/^vps:check-qris:([a-f\d]{24})$/i, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Mengecek pembayaran..." });
    if (!ctx.from || !gateway) return;
    const telegramId = String(ctx.from.id);
    const payment = await PaymentModel.findOne({ _id: ctx.match[1], kind: "VPS" }).lean();
    if (!payment || payment.telegramId !== telegramId || !payment.vpsOrderId) {
      return void await ctx.reply("Invoice VPS tidak ditemukan.");
    }
    if (payment.status === "PAID") {
      return void await ctx.reply("✅ Pembayaran VPS ini sudah terkonfirmasi. Instalasi sedang diproses.");
    }
    if (payment.status !== "PENDING") {
      return void await ctx.reply("⚠️ Invoice VPS sudah tidak aktif (" + payment.status + ").");
    }
    if (payment.expiresAt.getTime() <= Date.now()) {
      await PaymentModel.updateOne({ _id: payment._id, status: "PENDING" }, { $set: { status: "EXPIRED" } });
      await VpsInstallOrderModel.updateOne({ _id: payment.vpsOrderId, status: "PENDING_PAYMENT" }, { $set: { status: "CANCELLED", currentStep: "expired" } });
      return void await ctx.reply("⏱ Invoice VPS sudah kedaluwarsa. Silakan ulangi dari menu VPS Installer.");
    }
    let settlement: Awaited<ReturnType<DynamicGoBizGateway["getPaymentStatus"]>>;
    try {
      settlement = await gateway.getPaymentStatus({
        amount: payment.amount,
        createdAt: payment.createdAt,
        expiresAt: payment.expiresAt,
        merchantId: payment.merchantId,
      });
    } catch (error: unknown) {
      return void await ctx.reply("⚠️ Gagal menghubungi GoBiz: " + (error instanceof Error ? error.message : String(error)));
    }
    if (!settlement) {
      return void await ctx.reply("⏳ Pembayaran belum terdeteksi. Pastikan nominal transfer tepat Rp" + payment.amount.toLocaleString("id-ID") + ".");
    }
    const applied = await applyVpsQrisSettlement({
      paymentId: String(payment._id),
      vpsOrderId: String(payment.vpsOrderId),
      telegramId,
      transactionId: settlement.transactionId,
      settlement,
    });
    if (!applied) {
      return void await ctx.reply("⚠️ Pembayaran sudah diproses sebelumnya.");
    }
    await queue.add(
      "vps-install",
      { vpsInstallOrderId: String(payment.vpsOrderId) },
      { jobId: createVpsJobId(String(payment.vpsOrderId)), attempts: 1, removeOnComplete: true },
    );
    await ctx.reply("✅ <b>Pembayaran VPS terkonfirmasi!</b>\n\n🚀 Instalasi Windows dimulai otomatis. Progress akan dikirim ke sini.", { parse_mode: "HTML" });
  });

  bot.callbackQuery(/^vps:cancel-qris:([a-f\d]{24})$/i, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Membatalkan invoice..." });
    if (!ctx.from) return;
    const telegramId = String(ctx.from.id);
    const payment = await PaymentModel.findOneAndUpdate(
      { _id: ctx.match[1], kind: "VPS", telegramId, status: "PENDING" },
      { $set: { status: "CANCELLED" } },
      { new: true },
    ).lean();
    if (!payment || !payment.vpsOrderId) {
      return void await ctx.reply("⚠️ Invoice VPS ini sudah tidak bisa dibatalkan.");
    }
    await VpsInstallOrderModel.updateOne(
      { _id: payment.vpsOrderId, status: "PENDING_PAYMENT" },
      { $set: { status: "CANCELLED", currentStep: "cancelled" } },
    );
    doTokenVault.delete(telegramId, String(payment.vpsOrderId));
    await ctx.reply("❌ Pembayaran VPS <code>" + payment.providerReference + "</code> dibatalkan.", { parse_mode: "HTML" });
  });

  bot.callbackQuery("vps:pay-free", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Memverifikasi free akses..." });
    if (!ctx.from || !ctx.session.vpsImageId || !ctx.session.vpsHost || !ctx.session.vpsUsername || !hasVpsCredentials(ctx.session)) {
      return void await ctx.reply("Sesi installer tidak lengkap. Mulai ulang.");
    }
    const freeAccess = await getActiveVpsFreeAccess(String(ctx.from.id));
    if (!freeAccess) {
      return void await ctx.reply(
        "⚠️ Free akses VPS Installer Anda sudah berakhir atau tidak aktif. Silakan lanjutkan dengan Saldo atau QRIS.",
        { reply_markup: checkoutKeyboard(ctx, false) },
      );
    }

    let final: Awaited<ReturnType<typeof preflightCurrent>>;
    try {
      final = await preflightCurrent(ctx);
    } catch (error: unknown) {
      ctx.session.vpsAction = "choose_ip";
      await ctx.reply(
        "⛔ <b>SSH/PREFLIGHT GAGAL</b>\n\n" +
        (error instanceof Error ? error.message : String(error)) +
        "\n\nInstalasi belum dimulai. Perbaiki koneksi atau ganti VPS.",
        {
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard().text("🔄 Ganti IP / Port SSH", "vps:change-vps").text("❌ Batal", "vps:cancel"),
        },
      );
      return;
    }
    if (!final) return;
    const failures = checkImageCompatibility(final.image, final.preflight);
    if (failures.length) {
      return void await ctx.reply(formatVpsPreflight(final.image, final.preflight, failures), { parse_mode: "HTML", reply_markup: optionsKeyboard() });
    }

    const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).lean();
    if (!user) return void await ctx.reply("Akun tidak ditemukan.");

    const installerSettings = await loadVpsInstallerSettings();
    const wallpaperUrl = resolveVpsWallpaperUrl(installerSettings.globalWallpaperUrl, final.image.wallpaperUrl);
    const orderNumber = "VPS-FREE-" + randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase();
    const encryptedSsh = buildEncryptedSshFields(ctx.session);

    let order: VpsInstallOrderRecord;
    try {
      order = (await VpsInstallOrderModel.create({
        orderNumber,
        userId: user._id,
        imageId: final.image._id,
        imageName: final.image.name,
        imageUrl: imageForFirmware(final.image, final.preflight.firmware),
        firmware: final.preflight.firmware,
        price: 0,
        installChrome: (ctx.session as AdminContext["session"] & { vpsInstallChrome?: boolean }).vpsInstallChrome === true,
        sshHost: ctx.session.vpsHost,
        sshPort: ctx.session.vpsPort ?? 22,
        sshUsername: ctx.session.vpsUsername,
        ...encryptedSsh.set,
        status: "PAID",
        currentStep: "queued",
        progress: 1,
        wallpaperUrl,
        paymentReference: orderNumber,
        paidAt: new Date(),
        logs: [],
      })) as unknown as VpsInstallOrderRecord;
    } catch {
      await ctx.reply("❌ Order free akses gagal dibuat. Silakan coba lagi.");
      return;
    }

    try {
      await queue.add("vps-install", { vpsInstallOrderId: String(order._id) }, { jobId: createVpsJobId(String(order._id)), attempts: 1, removeOnComplete: true });
    } catch (error: unknown) {
      logger.error({ err: error, orderId: String(order._id), queue: "vps-install" }, "Failed to enqueue free VPS installer job");
      await VpsInstallOrderModel.updateOne(
        { _id: order._id },
        { $set: { status: "FAILED", currentStep: "queue_failed", failureReason: error instanceof Error ? error.message : String(error) } },
      );
      clearVpsSession(ctx);
      await ctx.reply("❌ Queue installer gagal. Silakan coba lagi.");
      return;
    }

    clearVpsSession(ctx);
    await ctx.reply(
      "🎁 <b>Free akses terverifikasi (Rp0).</b>\n\n" +
      "🧾 Order: <code>" + orderNumber + "</code>\n" +
      "🚀 VPS installation dimulai. Progress akan dikirim otomatis.",
      { parse_mode: "HTML" },
    );
  });
}

export async function showVpsCatalog(ctx: AdminContext): Promise<void> {
  const [settings, freeAccess] = await Promise.all([
    loadVpsInstallerSettings(),
    ctx.from ? getActiveVpsFreeAccess(String(ctx.from.id)) : Promise.resolve(null),
  ]);

  const freeBanner = freeAccess
    ? "🎁 <b>FREE AKSES AKTIF</b>\n⏱️ Berlaku: <b>" + formatFreeAccessExpiry(freeAccess.expiresAt) + "</b>\n\n"
    : "";
  const globalPriceLine = !freeAccess && settings.globalPrice !== null
    ? "💰 Harga Global: <b>Rp" + settings.globalPrice.toLocaleString("id-ID") + "</b>\n\n"
    : "";

  const kb = new InlineKeyboard()
    .text("🖥️ Install di VPS Sendiri (SSH)", "vps:mode:manual")
    .row();
  if (settings.doBuyerEnabled) {
    kb.text("☁️ Create VPS DigitalOcean (Akun Buyer)", "vps:mode:do").row();
  }
  kb.text("⬅️ Menu Utama", "main-menu");

  await ctx.reply(
    "🖥️ <b>VPS INSTALLER</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━\n\n" +
    freeBanner +
    globalPriceLine +
    "Pilih mode layanan:\n" +
    "• <b>Install di VPS Sendiri</b> — masukkan IP & SSH VPS Anda untuk install Windows.\n" +
    (settings.doBuyerEnabled
      ? "• <b>Create VPS DigitalOcean</b> — buat droplet baru di akun DO Anda (Windows otomatis Ubuntu → install Windows, atau Linux langsung kirim)."
      : "• <b>Create VPS DigitalOcean</b> — sementara dinonaktifkan oleh admin."),
    { parse_mode: "HTML", reply_markup: kb },
  );
}

export async function showManualVpsCatalog(ctx: AdminContext): Promise<void> {
  const [images, settings, freeAccess] = await Promise.all([
    VpsImageModel.find({ isActive: true }).sort({ category: 1, name: 1 }).lean(),
    loadVpsInstallerSettings(),
    ctx.from ? getActiveVpsFreeAccess(String(ctx.from.id)) : Promise.resolve(null),
  ]);
  if (!images.length) {
    await ctx.reply("Belum ada VPS image yang aktif.", { reply_markup: new InlineKeyboard().text("⬅️ Kembali", "vps:catalog") });
    return;
  }
  const groups = new Map<string, typeof images>();
  for (const image of images) {
    const group = groups.get(image.category) ?? [];
    group.push(image);
    groups.set(image.category, group);
  }
  const labels: Record<string, string> = { "windows-server": "🪟 WINDOWS SERVER", "windows-client": "💻 WINDOWS CLIENT", "ghost-spectre": "👻 GHOST SPECTRE", "custom": "🧩 CUSTOM" };
  const kb = new InlineKeyboard();
  for (const [category, list] of groups) {
    for (const image of list) {
      const price = resolveVpsInstallerPrice(image.price, settings.globalPrice);
      const priceLabel = freeAccess ? "🎁 GRATIS" : "Rp" + price.toLocaleString("id-ID");
      kb.text(image.name + " · " + priceLabel, "vps:image:" + image._id).row();
    }
    if (list.length) kb.text(labels[category] ?? category, "vps:mode:manual").row();
  }
  kb.text("⬅️ Kembali", "vps:catalog");
  const freeBanner = freeAccess
    ? "🎁 <b>FREE AKSES AKTIF</b>\n⏱️ Berlaku: <b>" + formatFreeAccessExpiry(freeAccess.expiresAt) + "</b>\n\n"
    : "";
  const averagesBlock = formatVpsCatalogAverages(images);
  await ctx.reply(
    "🖥️ <b>VPS WINDOWS INSTALLER (VPS SENDIRI)</b>\n\n" +
    freeBanner +
    "Pilih image. BIOS/UEFI akan ditentukan otomatis setelah SSH terhubung." +
    (averagesBlock ? "\n\n" + averagesBlock : ""),
    { parse_mode: "HTML", reply_markup: kb },
  );
}
