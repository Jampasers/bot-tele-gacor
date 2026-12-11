import { randomUUID } from "node:crypto";
import { logger } from "../../shared/logger.js";
import { Bot, InlineKeyboard } from "grammy";
import { VpsImageModel, VpsInstallOrderModel, UserModel } from "../../database/models/index.js";
import type { VpsImageRecord, VpsInstallOrderRecord } from "../../database/models/index.js";
import type { AdminContext } from "../admin/panel.js";
import { encryptSecret } from "./crypto.js";
import { checkImageCompatibility, imageForFirmware, preflightVps, ramMeetsMinimum, type VpsPreflight } from "./installer.js";
import { refundVpsBalance, chargeVpsBalance } from "./wallet.js";
import type { Queue } from "bullmq";
import type { QueuePayload } from "../../workers/queues/index.js";

function clearVpsSession(ctx: AdminContext): void {
  ctx.session.vpsAction = undefined;
  ctx.session.vpsImageId = undefined;
  ctx.session.vpsHost = undefined;
  ctx.session.vpsPort = undefined;
  ctx.session.vpsUsername = undefined;
  ctx.session.vpsPassword = undefined;
  ctx.session.vpsOrderId = undefined;
}

function createVpsJobId(orderId: string): string {
  // A completed BullMQ job may still exist under its old ID. Each explicit
  // user retry gets a fresh ID so a corrected credential set is actually queued.
  return "vps-" + orderId + "-" + randomUUID().slice(0, 8);
}

function formatPreflight(image: Pick<VpsImageRecord, "name" | "minStorageGB" | "minRamGB" | "minCpuCores" | "architecture">, p: VpsPreflight, failures: string[]): string {
  return [
    "🔍 <b>VPS PREFLIGHT</b>",
    "━━━━━━━━━━━━━━━━━━━━",
    "",
    "Image: <b>" + image.name + "</b>",
    "Firmware: <b>" + p.firmware.toUpperCase() + "</b> (otomatis)",
    "Disk: " + (p.diskBytes / 1024 ** 3).toFixed(1) + " GB · min " + image.minStorageGB + " GB " + (p.diskBytes >= image.minStorageGB * 1024 ** 3 ? "✅" : "❌"),
    "RAM: " + (p.ramBytes / 1024 ** 3).toFixed(1) + " GB · min " + image.minRamGB + " GB " + (ramMeetsMinimum(p.ramBytes, image.minRamGB) ? "✅" : "❌"),
    "CPU: " + p.cpuCores + " core · min " + image.minCpuCores + " " + (p.cpuCores >= image.minCpuCores ? "✅" : "❌"),
    "Arch: " + p.architecture + " · " + image.architecture,
    "Direct disk: " + (p.directDisk ? "✅" : "❌"),
    "Tools: " + (p.toolsReady ? "✅" : "❌"),
    "",
    failures.length ? "❌ <b>INSTALLASI DIBLOKIR</b>\n" + failures.map((x) => "• " + x).join("\n") : "✅ <b>VPS KOMPATIBEL</b>",
  ].join("\n");
}

async function preflightCurrent(ctx: AdminContext): Promise<{ image: VpsImageRecord; preflight: VpsPreflight } | null> {
  const imageId = ctx.session.vpsImageId;
  const host = ctx.session.vpsHost;
  if (!imageId || !host || !ctx.session.vpsUsername || ctx.session.vpsPassword === undefined) return null;
  const image = await VpsImageModel.findOne({ _id: imageId, isActive: true }).lean<VpsImageRecord>();
  if (!image) {
    await ctx.reply("Image tidak tersedia.");
    clearVpsSession(ctx);
    return null;
  }
  const preflight = await preflightVps({ host, port: ctx.session.vpsPort ?? 22, username: ctx.session.vpsUsername, password: ctx.session.vpsPassword });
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

export function registerVpsUser(bot: Bot<AdminContext>, queue: Queue<QueuePayload>): void {
  bot.command("vps", async (ctx) => {
    await showVpsCatalog(ctx);
  });

  bot.callbackQuery("vps:catalog", async (ctx) => {
    await ctx.answerCallbackQuery();
    await showVpsCatalog(ctx);
  });

  bot.callbackQuery(/^vps:image:([a-f\d]{24})$/i, async (ctx) => {
    await ctx.answerCallbackQuery();
    const image = await VpsImageModel.findOne({ _id: ctx.match[1], isActive: true }).lean();
    if (!image) return void await ctx.reply("Image tidak tersedia.");
    await ctx.reply(
      "🖥️ <b>" + image.name + "</b>\n\n" +
      (image.description ? image.description + "\n\n" : "") +
      "💰 Harga: <b>Rp" + image.price.toLocaleString("id-ID") + "</b>\n" +
      "💾 Storage: " + image.minStorageGB + " GB\n" +
      "🧠 RAM: " + image.minRamGB + " GB\n" +
      "⚙️ CPU: " + image.minCpuCores + " core\n\n" +
      "Boot mode akan dideteksi otomatis dari VPS.",
      { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("🚀 Mulai Install", "vps:start:" + image._id).row().text("⬅️ Images", "vps:catalog") },
    );
  });

  bot.callbackQuery(/^vps:start:([a-f\d]{24})$/i, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.vpsImageId = ctx.match[1];

    // Saat user mengganti image, reuse koneksi VPS yang sudah diisi sebelumnya.
    if (ctx.session.vpsHost && ctx.session.vpsUsername && ctx.session.vpsPassword !== undefined) {
      ctx.session.vpsAction = undefined;
      await ctx.reply("🔍 Mengecek image baru dengan koneksi VPS yang sama...");
      try {
        const result = await preflightCurrent(ctx);
        if (!result) return;
        const failures = checkImageCompatibility(result.image, result.preflight);
        await ctx.reply(formatPreflight(result.image, result.preflight, failures), {
          parse_mode: "HTML",
          reply_markup: failures.length
            ? optionsKeyboard(ctx.session.vpsOrderId)
            : new InlineKeyboard()
                .text("💳 Bayar & Install", "vps:pay")
                .row()
                .text("🪟 Ganti Image", "vps:change-image")
                .text("🖥️ Ganti VPS", "vps:change-vps"),
        });
      } catch (error: unknown) {
        ctx.session.vpsAction = "choose_ip";
        await ctx.reply(
          "⛔ <b>SSH/PREFLIGHT GAGAL</b>\\n\\n" +
          (error instanceof Error ? error.message : String(error)) +
          "\\n\\nTidak ada instalasi atau perubahan disk yang dijalankan. Bot tidak akan mengulang koneksi otomatis. Ganti IP/port atau batalkan.",
          {
            parse_mode: "HTML",
            reply_markup: new InlineKeyboard().text("🔄 Ganti IP / Port SSH", "vps:change-vps").text("❌ Batal", "vps:cancel"),
          },
        );
      }
      return;
    }

    await next();
  });

  bot.callbackQuery("vps:pay", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Memvalidasi VPS..." });
    if (!ctx.from || !ctx.session.vpsImageId || !ctx.session.vpsHost || !ctx.session.vpsUsername || ctx.session.vpsPassword === undefined) return void await ctx.reply("Sesi installer tidak lengkap. Mulai ulang.");
    const result = await preflightCurrent(ctx);
    if (!result) return;
    const failures = checkImageCompatibility(result.image, result.preflight);
    if (failures.length) {
      return void await ctx.reply(formatPreflight(result.image, result.preflight, failures), { parse_mode: "HTML", reply_markup: optionsKeyboard() });
    }

    const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).lean();
    if (!user || user.balance < result.image.price) {
      return void await ctx.reply("💰 Saldo tidak cukup. Harga install: Rp" + result.image.price.toLocaleString("id-ID") + "\nSaldo: Rp" + (user?.balance ?? 0).toLocaleString("id-ID"));
    }

    const orderNumber = "VPS-" + randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase();
    const charged = await chargeVpsBalance(user.telegramId, result.image.price, orderNumber);
    if (!charged) return void await ctx.reply("Saldo berubah saat proses pembayaran. Silakan coba lagi.");

    const final = await preflightCurrent(ctx);
    if (!final) {
      await refundVpsBalance(user.telegramId, result.image.price, orderNumber + ":final-preflight");
      return void await ctx.reply("❌ Final preflight gagal. Saldo dikembalikan.", { reply_markup: new InlineKeyboard().text("🖥️ VPS Installer", "vps:catalog") });
    }

    const finalFailures = checkImageCompatibility(final.image, final.preflight);
    let order: VpsInstallOrderRecord;
    try {
      order = (await VpsInstallOrderModel.create({
      orderNumber,
      userId: user._id,
      imageId: final.image._id,
      imageName: final.image.name,
      imageUrl: imageForFirmware(final.image, final.preflight.firmware),
      firmware: final.preflight.firmware,
      price: final.image.price,
      sshHost: ctx.session.vpsHost,
      sshPort: ctx.session.vpsPort ?? 22,
      sshUsername: ctx.session.vpsUsername,
      sshPasswordEncrypted: encryptSecret(ctx.session.vpsPassword),
      status: finalFailures.length ? "PREFLIGHT_FAILED" : "PAID",
      currentStep: finalFailures.length ? "preflight_failed" : "queued",
      progress: finalFailures.length ? 0 : 1,
      wallpaperUrl: final.image.wallpaperUrl || undefined,
      logs: finalFailures,
      })) as unknown as VpsInstallOrderRecord;
    } catch (error: unknown) {
      await refundVpsBalance(user.telegramId, result.image.price, orderNumber + ":create-failed");
      await ctx.reply("❌ Order gagal dibuat. Pembayaran dikembalikan ke saldo.");
      return;
    }

    if (finalFailures.length) {
      ctx.session.vpsOrderId = String(order._id);
      await ctx.reply(formatPreflight(final.image, final.preflight, finalFailures) + "\n\nPembayaran sudah ditahan. Pilih tindakan:", { parse_mode: "HTML", reply_markup: optionsKeyboard(String(order._id)) });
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
}

export async function showVpsCatalog(ctx: AdminContext): Promise<void> {
  const images = await VpsImageModel.find({ isActive: true }).sort({ category: 1, name: 1 }).lean();
  if (!images.length) {
    await ctx.reply("Belum ada VPS image yang aktif.", { reply_markup: new InlineKeyboard().text("⬅️ Menu", "shop") });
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
    for (const image of list) kb.text(image.name + " · Rp" + image.price.toLocaleString("id-ID"), "vps:image:" + image._id).row();
    if (list.length) kb.text(labels[category] ?? category, "vps:catalog").row();
  }
  await ctx.reply("🖥️ <b>VPS WINDOWS INSTALLER</b>\n\nPilih image. BIOS/UEFI akan ditentukan otomatis setelah SSH terhubung.", { parse_mode: "HTML", reply_markup: kb });
}
