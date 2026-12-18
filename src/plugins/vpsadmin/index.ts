import { InputFile, InlineKeyboard, type Bot } from "grammy";
import { BotConfigModel, VpsImageModel, VpsInstallOrderModel } from "../../database/models/index.js";
import { loadConfig } from "../../config/env.js";
import { loadVpsInstallerSettings, resolveVpsInstallerPrice } from "../../vps/settings.js";
import { formatAverageDurationLabel } from "../../vps/installStats.js";
import { adminOnly, writeAdminAudit } from "../../modules/admin/auth.js";
import { encryptSecret } from "../../vps/crypto.js";
import type { AdminContext } from "../../modules/admin/panel.js";

type VpsAdminAction =
  | { type: "vps_add" }
  | { type: "vps_edit"; imageId: string }
  | { type: "vps_url"; imageId: string; firmware: "bios" | "uefi" }
  | { type: "vps_price"; imageId: string }
  | { type: "vps_req"; imageId: string }
  | { type: "vps_postinstall"; imageId: string }
  | { type: "vps_advanced"; imageId: string }
  | { type: "vps_global_price" }
  | { type: "vps_global_wallpaper" };

export async function handleVpsAdminAction(ctx: AdminContext, input: string): Promise<boolean> {
  const action = ctx.session.adminAction as VpsAdminAction | undefined;
  if (!action || !action.type.startsWith("vps_")) return false;

  if (action.type === "vps_global_price") {
    const raw = input.trim();
    const price = raw === "-" ? null : Number(raw);
    if (price !== null && (!Number.isSafeInteger(price) || price < 1)) {
      await ctx.reply("Harga global harus integer Rupiah > 0. Kirim <code>-</code> untuk kembali memakai harga fallback per-image.", { parse_mode: "HTML" });
      return true;
    }
    await BotConfigModel.updateOne({}, { $set: { vpsInstallerPrice: price } }, { upsert: true });
    ctx.session.adminAction = undefined;
    await writeAdminAudit({ actorId: String(ctx.from?.id ?? "unknown"), action: "VPS_GLOBAL_PRICE_UPDATE", resource: "vps-settings", resourceId: "global", metadata: { globalPrice: price === null ? "per-image-fallback" : price } });
    await renderVpsGlobalSettings(ctx);
    return true;
  }

  if (action.type === "vps_global_wallpaper") {
    const url = input.trim();
    if (url !== "-" && (!/^https?:\/\//i.test(url) || url.length > 2048)) {
      await ctx.reply("Kirim gambar langsung atau URL http/https. Kirim <code>-</code> untuk menghapus wallpaper global.", { parse_mode: "HTML" });
      return true;
    }
    const wallpaperUrl = url === "-" ? "" : url;
    await BotConfigModel.updateOne({}, { $set: { vpsGlobalWallpaperUrl: wallpaperUrl } }, { upsert: true });
    ctx.session.adminAction = undefined;
    await writeAdminAudit({ actorId: String(ctx.from?.id ?? "unknown"), action: "VPS_GLOBAL_WALLPAPER_UPDATE", resource: "vps-settings", resourceId: "global", metadata: { wallpaperConfigured: Boolean(wallpaperUrl) } });
    await renderVpsGlobalSettings(ctx);
    return true;
  }
  if (action.type === "vps_add") {
    const p = input.split("|").map((v) => v.trim());
    if (p.length < 8) {
      await ctx.reply("Format:\n<code>category | nama | harga | storageGB | ramGB | cpu | biosURL | uefiURL | deskripsi</code>", { parse_mode: "HTML" });
      return true;
    }
    const [category, name, rawPrice, rawStorage, rawRam, rawCpu, biosUrl, uefiUrl, ...description] = p;
    if (!["windows-server", "windows-client", "ghost-spectre", "custom"].includes(category ?? "")) {
      await ctx.reply("Category: windows-server, windows-client, ghost-spectre, custom.");
      return true;
    }
    const price = Number(rawPrice), minStorageGB = Number(rawStorage), minRamGB = Number(rawRam), minCpuCores = Number(rawCpu);
    if (![price, minStorageGB, minRamGB, minCpuCores].every((v) => Number.isSafeInteger(v) && v > 0) || !name || !/^https?:\/\//i.test(biosUrl ?? "") || !/^https?:\/\//i.test(uefiUrl ?? "")) {
      await ctx.reply("Data tidak valid. URL harus http/https dan requirement harus angka positif.");
      return true;
    }
    const image = await VpsImageModel.create({ category, name, price, minStorageGB, minRamGB, minCpuCores, biosUrl, uefiUrl, description: description.join(" | ") });
    ctx.session.adminAction = undefined;
    await writeAdminAudit({ actorId: String(ctx.from?.id ?? "unknown"), action: "VPS_IMAGE_CREATE", resource: "vps-image", resourceId: String(image._id), metadata: { name, price } });
    await ctx.reply("✅ VPS image dibuat.", { reply_markup: new InlineKeyboard().text("🖥️ VPS Images", "vpsadmin:list") });
    return true;
  }

  if (action.type === "vps_edit") {
    const p = input.split("|").map((v) => v.trim());
    if (p.length < 8) {
      await ctx.reply("Format:\n<code>nama | harga | storageGB | ramGB | cpu | biosURL | uefiURL | deskripsi</code>", { parse_mode: "HTML" });
      return true;
    }
    const [name, rawPrice, rawStorage, rawRam, rawCpu, biosUrl, uefiUrl, ...description] = p;
    const price = Number(rawPrice), minStorageGB = Number(rawStorage), minRamGB = Number(rawRam), minCpuCores = Number(rawCpu);
    if (![price, minStorageGB, minRamGB, minCpuCores].every((v) => Number.isSafeInteger(v) && v > 0) || !name || !/^https?:\/\//i.test(biosUrl ?? "") || !/^https?:\/\//i.test(uefiUrl ?? "")) {
      await ctx.reply("Data tidak valid.");
      return true;
    }
    const image = await VpsImageModel.findByIdAndUpdate(action.imageId, { $set: { name, price, minStorageGB, minRamGB, minCpuCores, biosUrl, uefiUrl, description: description.join(" | ") } }, { new: true, runValidators: true });
    if (!image) {
      ctx.session.adminAction = undefined;
      await ctx.reply("Image tidak ditemukan.");
      return true;
    }
    ctx.session.adminAction = undefined;
    await writeAdminAudit({ actorId: String(ctx.from?.id ?? "unknown"), action: "VPS_IMAGE_UPDATE", resource: "vps-image", resourceId: action.imageId, metadata: { name, price } });
    await ctx.reply("✅ VPS image diperbarui.", { reply_markup: new InlineKeyboard().text("🖥️ VPS Images", "vpsadmin:list") });
    return true;
  }

  if (action.type === "vps_url") {
    const url = input.trim();
    if (!/^https?:\/\//i.test(url)) {
      await ctx.reply("URL harus http/https.");
      return true;
    }
    const field = action.firmware === "bios" ? "biosUrl" : "uefiUrl";
    await VpsImageModel.updateOne({ _id: action.imageId }, { $set: { [field]: url } });
    ctx.session.adminAction = undefined;
    await writeAdminAudit({ actorId: String(ctx.from?.id ?? "unknown"), action: "VPS_IMAGE_URL_UPDATE", resource: "vps-image", resourceId: action.imageId, metadata: { firmware: action.firmware } });
    await ctx.reply("✅ URL image diperbarui.", { reply_markup: new InlineKeyboard().text("🖥️ VPS Images", "vpsadmin:list") });
    return true;
  }

  if (action.type === "vps_price") {
    const price = Number(input.trim());
    if (!Number.isSafeInteger(price) || price < 1) {
      await ctx.reply("Harga harus integer > 0.");
      return true;
    }
    await VpsImageModel.updateOne({ _id: action.imageId }, { $set: { price } });
    ctx.session.adminAction = undefined;
    await writeAdminAudit({ actorId: String(ctx.from?.id ?? "unknown"), action: "VPS_IMAGE_PRICE_UPDATE", resource: "vps-image", resourceId: action.imageId, metadata: { price } });
    await ctx.reply("✅ Harga diperbarui.", { reply_markup: new InlineKeyboard().text("🖥️ VPS Images", "vpsadmin:list") });
    return true;
  }

  if (action.type === "vps_postinstall") {
    await ctx.deleteMessage().catch(() => undefined);
    const p = input.split("|").map((v) => v.trim());
    const [rdpUsername, rdpPassword, wallpaperUrl] = p;
    if (!rdpUsername || !rdpPassword || !/^https?:\/\//i.test(wallpaperUrl ?? "")) {
      await ctx.reply("Format: <code>rdpUsername | rdpPassword | wallpaperURL</code>", { parse_mode: "HTML" });
      return true;
    }
    await VpsImageModel.updateOne({ _id: action.imageId }, { $set: { rdpUsername, rdpPasswordEncrypted: encryptSecret(rdpPassword), wallpaperUrl } });
    ctx.session.adminAction = undefined;
    await writeAdminAudit({ actorId: String(ctx.from?.id ?? "unknown"), action: "VPS_IMAGE_POSTINSTALL_UPDATE", resource: "vps-image", resourceId: action.imageId, metadata: { rdpUsername, wallpaperConfigured: true } });
    await ctx.reply("✅ RDP credential + wallpaper config diperbarui.", { reply_markup: new InlineKeyboard().text("🖥️ VPS Images", "vpsadmin:list") });
    return true;
  }

  if (action.type === "vps_advanced") {
    const p = input.split("|").map((v) => v.trim());
    const [category, architecture, checksumType, checksum, ...description] = p;
    if (!["windows-server", "windows-client", "ghost-spectre", "custom"].includes(category ?? "") || !["x64", "arm64", "any"].includes(architecture ?? "") || !["", "sha256", "sha512"].includes(checksumType ?? "")) {
      await ctx.reply("Format: <code>category | architecture | checksumType | checksum | description</code>", { parse_mode: "HTML" });
      return true;
    }
    await VpsImageModel.updateOne({ _id: action.imageId }, { $set: { category, architecture, checksumType, checksum: checksum || "", description: description.join(" | ") } });
    ctx.session.adminAction = undefined;
    await writeAdminAudit({ actorId: String(ctx.from?.id ?? "unknown"), action: "VPS_IMAGE_ADVANCED_UPDATE", resource: "vps-image", resourceId: action.imageId, metadata: { category, architecture, checksumType } });
    await ctx.reply("✅ Advanced config diperbarui.", { reply_markup: new InlineKeyboard().text("🖥️ VPS Images", "vpsadmin:list") });
    return true;
  }

  if (action.type === "vps_req") {
    const p = input.split("|").map((v) => Number(v.trim()));
    if (p.length !== 3 || !p.every((v) => Number.isSafeInteger(v) && v > 0)) {
      await ctx.reply("Format: <code>storageGB | ramGB | cpuCores</code>", { parse_mode: "HTML" });
      return true;
    }
    await VpsImageModel.updateOne({ _id: action.imageId }, { $set: { minStorageGB: p[0], minRamGB: p[1], minCpuCores: p[2] } });
    ctx.session.adminAction = undefined;
    await writeAdminAudit({ actorId: String(ctx.from?.id ?? "unknown"), action: "VPS_IMAGE_REQUIREMENTS_UPDATE", resource: "vps-image", resourceId: action.imageId });
    await ctx.reply("✅ Requirement diperbarui.", { reply_markup: new InlineKeyboard().text("🖥️ VPS Images", "vpsadmin:list") });
    return true;
  }

  return false;
}

async function renderVpsGlobalSettings(ctx: AdminContext): Promise<void> {
  const settings = await loadVpsInstallerSettings();
  const price = settings.globalPrice === null
    ? "Belum diatur (masih memakai harga fallback per-image)."
    : "Rp" + settings.globalPrice.toLocaleString("id-ID");
  const wallpaper = !settings.globalWallpaperUrl
    ? "Belum diatur (memakai wallpaper fallback per-image jika tersedia)."
    : settings.globalWallpaperUrl.startsWith("tgfile:")
      ? "Gambar Telegram"
      : settings.globalWallpaperUrl;
  const kb = new InlineKeyboard()
    .text("💰 Atur Harga Global", "vpsadmin:global-price")
    .row()
    .text("🖼️ Atur Wallpaper Global", "vpsadmin:global-wallpaper")
    .text("👁️ Cek Wallpaper", "vpsadmin:preview-wallpaper")
    .row()
    .text("⬅️ VPS Images", "vpsadmin:list");
  await ctx.reply(
    "⚙️ VPS INSTALLER GLOBAL SETTINGS\n\n" +
    "💰 Harga installer: " + price + "\n" +
    "🖼️ Wallpaper global: " + wallpaper + "\n\n" +
    "Harga global berlaku untuk semua image dan order baru. Order yang sudah dibayar tetap memakai harga saat order dibuat.\n" +
    "Wallpaper global dipakai untuk semua order baru; jika belum diatur, installer memakai wallpaper fallback milik image.",
    { reply_markup: kb },
  );
}

function adminKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("➕ Add Image", "vpsadmin:add")
    .text("⚙️ Global Settings", "vpsadmin:settings")
    .row()
    .text("📋 Orders", "vpsadmin:orders:1")
    .text("⬅️ Admin Panel", "panel:home");
}

export function registerVpsAdminPanel(bot: Bot<AdminContext>): void {
  bot.callbackQuery("vpsadmin:list", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const [images, settings] = await Promise.all([
      VpsImageModel.find().sort({ category: 1, createdAt: 1 }).lean(),
      loadVpsInstallerSettings(),
    ]);
    const globalPriceLabel = settings.globalPrice === null
      ? "Harga global belum diatur; memakai harga fallback per-image."
      : "Harga global: Rp" + settings.globalPrice.toLocaleString("id-ID") + " (berlaku untuk semua image).";
    const lines = images.map((x) =>
      (x.isActive ? "🟢 " : "🔴 ") + x.name + " · " +
      (settings.globalPrice === null
        ? "fallback Rp" + x.price.toLocaleString("id-ID")
        : "global Rp" + settings.globalPrice.toLocaleString("id-ID")) +
      " · " + x.minStorageGB + "GB/" + x.minRamGB + "GB/" + x.minCpuCores + "C" +
      ((x.installDurationCount ?? 0) > 0 ? " · ⏱️ " + formatAverageDurationLabel(x.avgInstallDurationMs, x.installDurationCount) : "")
    );
    const text = [
      "🖥️ <b>VPS IMAGE CONFIG</b>",
      "━━━━━━━━━━━━━━━━━━━━",
      "",
      globalPriceLabel,
      "",
      ...lines,
      "",
      "Wallpaper global: " + (settings.globalWallpaperUrl ? "aktif" : "belum diatur; memakai fallback per-image jika tersedia."),
    ].join("\n");
    const kb = new InlineKeyboard();
    for (const image of images) kb.text(image.name.slice(0, 30), "vpsadmin:image:" + image._id).row();
    kb.text("➕ Add Image", "vpsadmin:add").text("⚙️ Global Settings", "vpsadmin:settings").row().text("📋 Orders", "vpsadmin:orders:1").row().text("⬅️ Panel", "panel:home");
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
  });

  bot.callbackQuery("vpsadmin:settings", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderVpsGlobalSettings(ctx);
  });

  bot.callbackQuery("vpsadmin:global-price", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = { type: "vps_global_price" };
    await ctx.reply("💰 Kirim harga installer global dalam Rupiah, contoh <code>25000</code>. Kirim <code>-</code> untuk kembali ke harga fallback per-image.", { parse_mode: "HTML" });
  });

  bot.callbackQuery("vpsadmin:global-wallpaper", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = { type: "vps_global_wallpaper" };
    await ctx.reply("🖼️ Kirim <b>gambar</b> wallpaper langsung di chat atau kirim URL http/https.\n\nKirim <code>-</code> untuk menghapus wallpaper global.", { parse_mode: "HTML" });
  });

  bot.on("message:photo", adminOnly, async (ctx) => {
    if (ctx.session.adminAction?.type !== "vps_global_wallpaper") return;
    const photo = ctx.message.photo.at(-1);
    if (!photo) return void await ctx.reply("❌ Foto tidak ditemukan. Coba kirim ulang.");
    const fileId = photo.file_id;
    await BotConfigModel.updateOne(
      {},
      { $set: { vpsGlobalWallpaperUrl: "tgfile:" + fileId } },
      { upsert: true },
    );
    ctx.session.adminAction = undefined;
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "VPS_GLOBAL_WALLPAPER_UPDATE",
      resource: "vps-settings",
      resourceId: "global",
      metadata: { wallpaperConfigured: true, source: "telegram-photo" },
    });
    await ctx.reply("✅ Wallpaper global berhasil diset dari gambar Telegram.", {
      reply_markup: new InlineKeyboard()
        .text("👁️ Cek Wallpaper", "vpsadmin:preview-wallpaper")
        .text("⚙️ Settings", "vpsadmin:settings"),
    });
  });

  bot.callbackQuery("vpsadmin:preview-wallpaper", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const settings = await loadVpsInstallerSettings();
    const wallpaperUrl = settings.globalWallpaperUrl;
    if (!wallpaperUrl) {
      await ctx.reply("🖼️ Belum ada wallpaper global yang di-set.");
      return;
    }

    try {
      let response: Response;
      if (wallpaperUrl.startsWith("tgfile:")) {
        const fileId = wallpaperUrl.slice("tgfile:".length);
        const config = loadConfig();
        const file = await ctx.api.getFile(fileId);
        if (!file.file_path) throw new Error("Telegram file path tidak tersedia.");
        response = await fetch(
          "https://api.telegram.org/file/bot" + config.BOT_TOKEN + "/" + file.file_path,
          { signal: AbortSignal.timeout(15_000) },
        );
      } else {
        response = await fetch(wallpaperUrl, { signal: AbortSignal.timeout(15_000) });
      }
      if (!response.ok) throw new Error("HTTP " + response.status);

      const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length || bytes.length > 10 * 1024 * 1024) {
        throw new Error("Ukuran wallpaper tidak valid.");
      }

      const extension = contentType === "image/png" ? "png"
        : contentType === "image/webp" ? "webp"
        : contentType === "image/jpeg" ? "jpg"
        : wallpaperUrl.split(/[?#]/)[0]?.toLowerCase().endsWith(".png") ? "png"
        : wallpaperUrl.split(/[?#]/)[0]?.toLowerCase().endsWith(".webp") ? "webp"
        : "jpg";

      await ctx.replyWithPhoto(
        new InputFile(bytes, "vps-wallpaper." + extension),
        {
          caption: "🖼️ <b>WALLPAPER GLOBAL</b>\n\nSumber: " + (wallpaperUrl.startsWith("tgfile:") ? "Gambar Telegram" : "URL"),
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard()
            .text("🖼️ Ganti Wallpaper", "vpsadmin:global-wallpaper")
            .text("⚙️ Settings", "vpsadmin:settings"),
        },
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await ctx.reply(
        "❌ Gagal mengambil wallpaper untuk preview.\n\nURL: " + wallpaperUrl + "\nError: " + detail,
        { reply_markup: new InlineKeyboard().text("🖼️ Ganti Wallpaper", "vpsadmin:global-wallpaper") },
      );
    }
  });

  bot.callbackQuery("vpsadmin:add", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = { type: "vps_add" };
    await ctx.reply("➕ <b>ADD VPS IMAGE</b>\n\n<code>category | nama | hargaFallback | storageGB | ramGB | cpu | biosURL | uefiURL | deskripsi</code>\n\nHarga fallback hanya dipakai kalau harga global belum diatur.", { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("❌ Cancel", "vpsadmin:list") });
  });

  bot.callbackQuery(/^vpsadmin:image:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const image = await VpsImageModel.findById(ctx.match[1]).lean();
    if (!image) return void await ctx.reply("Image tidak ditemukan.");
    const settings = await loadVpsInstallerSettings();
    const effectivePrice = resolveVpsInstallerPrice(image.price, settings.globalPrice);
    const text = [
      "🖥️ <b>VPS IMAGE</b>", "", "Nama: <b>" + image.name + "</b>", "Category: " + image.category,
      "Harga jual: Rp" + effectivePrice.toLocaleString("id-ID") + (settings.globalPrice === null ? " (fallback)" : " (GLOBAL)"),
      "Harga fallback image: Rp" + image.price.toLocaleString("id-ID"),
      "Wallpaper image fallback: " + (image.wallpaperUrl || "—"),
      "Storage: " + image.minStorageGB + " GB", "RAM: " + image.minRamGB + " GB", "CPU: " + image.minCpuCores + " core",
      "BIOS: " + (image.biosUrl || "—"), "UEFI: " + (image.uefiUrl || "—"), "Status: " + (image.isActive ? "ON" : "OFF"),
    ].join("\n");
    const kb = new InlineKeyboard()
      .text("✏️ Edit", "vpsadmin:edit:" + image._id).text("💰 Harga Fallback", "vpsadmin:price:" + image._id).row()
      .text("🔗 BIOS URL", "vpsadmin:url:bios:" + image._id).text("🔗 UEFI URL", "vpsadmin:url:uefi:" + image._id).row()
      .text("⚙️ Requirements", "vpsadmin:req:" + image._id).row()
      .text("🖥️ RDP + Wallpaper Fallback", "vpsadmin:postinstall:" + image._id).row()
      .text("🧩 Advanced", "vpsadmin:advanced:" + image._id).row()
      .text(image.isActive ? "🔴 Disable" : "🟢 Enable", "vpsadmin:toggle:" + image._id).row()
      .text("⬅️ Images", "vpsadmin:list");
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
  });

  bot.callbackQuery(/^vpsadmin:toggle:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const image = await VpsImageModel.findById(ctx.match[1]);
    if (!image) return void await ctx.reply("Image tidak ditemukan.");
    image.isActive = !image.isActive;
    await image.save();
    await writeAdminAudit({ actorId: String(ctx.from?.id ?? "unknown"), action: "VPS_IMAGE_STATUS", resource: "vps-image", resourceId: String(image._id), metadata: { isActive: image.isActive } });
    await ctx.reply("Status image: " + (image.isActive ? "ON" : "OFF"), { reply_markup: adminKeyboard() });
  });

  bot.callbackQuery(/^vpsadmin:edit:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = { type: "vps_edit", imageId: ctx.match[1] };
    await ctx.reply("✏️ <b>EDIT VPS IMAGE</b>\n\n<code>nama | hargaFallback | storageGB | ramGB | cpu | biosURL | uefiURL | deskripsi</code>", { parse_mode: "HTML" });
  });

  bot.callbackQuery(/^vpsadmin:url:(bios|uefi):([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = { type: "vps_url", imageId: ctx.match[2], firmware: ctx.match[1] as "bios" | "uefi" };
    await ctx.reply("🔗 Kirim URL image " + ctx.match[1].toUpperCase() + ".");
  });

  bot.callbackQuery(/^vpsadmin:price:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = { type: "vps_price", imageId: ctx.match[1] };
    await ctx.reply("💰 Kirim harga fallback image. Harga global tetap dipakai selama sudah diatur.");
  });

  bot.callbackQuery(/^vpsadmin:postinstall:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = { type: "vps_postinstall", imageId: ctx.match[1] };
    await ctx.reply("🖥️ <b>RDP + WALLPAPER FALLBACK</b>\n\n<code>rdpUsername | rdpPassword | wallpaperURL</code>\n\nWallpaper per-image hanya dipakai jika wallpaper global belum diatur. Password tidak akan masuk audit log.", { parse_mode: "HTML" });
  });

  bot.callbackQuery(/^vpsadmin:advanced:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = { type: "vps_advanced", imageId: ctx.match[1] };
    await ctx.reply("🧩 <b>ADVANCED CONFIG</b>\n\n<code>category | architecture | checksumType | checksum | description</code>", { parse_mode: "HTML" });
  });

  bot.callbackQuery(/^vpsadmin:req:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = { type: "vps_req", imageId: ctx.match[1] };
    await ctx.reply("⚙️ Kirim requirement: <code>storageGB | ramGB | cpuCores</code>", { parse_mode: "HTML" });
  });

  bot.callbackQuery(/^vpsadmin:orders:(\d+)$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const page = Math.max(1, Number(ctx.match[1]));
    const size = 10;
    const total = await VpsInstallOrderModel.countDocuments();
    const pages = Math.max(1, Math.ceil(total / size));
    const orders = await VpsInstallOrderModel.find().sort({ createdAt: -1 }).skip((page - 1) * size).limit(size).lean();
    const lines = orders.map((x) => `${x.orderNumber} · ${x.status} · ${x.imageName} · ${x.sshHost} · ${x.progress}%`);
    const kb = new InlineKeyboard();
    if (page > 1) kb.text("‹ Prev", "vpsadmin:orders:" + (page - 1));
    kb.text(page + "/" + pages, "vpsadmin:orders:" + page);
    if (page < pages) kb.text("Next ›", "vpsadmin:orders:" + (page + 1));
    kb.row().text("⬅️ Images", "vpsadmin:list");
    await ctx.reply("📋 <b>VPS ORDERS</b>\n\n<code>" + (lines.join("\n") || "Belum ada.") + "</code>", { parse_mode: "HTML", reply_markup: kb });
  });
}
