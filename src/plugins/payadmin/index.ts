import { InlineKeyboard, type Bot } from "grammy";
import { loadConfig } from "../../config/env.js";
import { BotConfigModel } from "../../database/models/index.js";
import { dynamicPayload } from "../../integrations/payment/gobiz.js";
import { readQrCodeImage } from "../../integrations/payment/qr-reader.js";
import { adminOnly, writeAdminAudit } from "../../modules/admin/auth.js";
import type { AdminContext } from "../../modules/admin/panel.js";
import {
  loadPaymentSettings,
  type DynamicGoBizGateway,
} from "../../modules/payments/settings.js";
import { encryptSecret } from "../../vps/crypto.js";

export type PaymentAdminAction =
  | { type: "pay_merchant" }
  | { type: "pay_gobiz_login" }
  | { type: "pay_token" }
  | { type: "pay_qris" }
  | { type: "pay_expiry" };

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!local || !domain) return "***";
  const prefix = local.slice(0, Math.min(3, local.length));
  return prefix + "***@" + domain;
}

async function renderPaymentSettings(ctx: AdminContext): Promise<void> {
  const s = await loadPaymentSettings();

  const merchantLabel = s.sources.merchantId === "panel"
    ? "<code>" + escapeHtml(s.merchantId) + "</code> (Panel)"
    : s.sources.merchantId === "env"
      ? "<code>" + escapeHtml(s.merchantId) + "</code> (.env)"
      : "❌ Belum diatur";

  const authLabel = s.sources.auth === "panel_login"
    ? "✅ GoBiz Email + Password (" + escapeHtml(maskEmail(s.gobizEmail)) + ", Panel)"
    : s.sources.auth === "panel_token"
      ? "✅ Access Token (Panel)"
      : s.sources.auth === "env_login"
        ? "✅ GoBiz Email + Password (" + escapeHtml(maskEmail(s.gobizEmail)) + ", .env)"
        : s.sources.auth === "env_token"
          ? "✅ Access Token (.env)"
          : "❌ Belum diatur";

  const qrisLabel = s.sources.qris === "panel"
    ? "✅ Tersimpan (Panel · " + s.qrisStaticPayload.length + " char)"
    : s.sources.qris === "env_payload"
      ? "✅ Static Payload (.env)"
      : s.sources.qris === "env_image"
        ? "✅ Image Path (.env)"
        : "❌ Belum diatur";

  const expiryLabel = s.expiryMinutes + " menit (" + (s.sources.expiry === "panel" ? "Panel" : ".env") + ")";

  const kb = new InlineKeyboard()
    .text("🏪 Set Merchant ID", "payadmin:merchant")
    .text("📧 GoBiz Email & Pass", "payadmin:gobiz-login")
    .row()
    .text("🔑 Set Access Token", "payadmin:token")
    .text("📱 Upload / Paste QRIS", "payadmin:qris")
    .row()
    .text("⏱️ Set Expiry", "payadmin:expiry")
    .text("🧪 Test Koneksi", "payadmin:test")
    .row()
    .text("🗑️ Reset ke .env", "payadmin:reset")
    .text("⬅️ Panel", "panel:home");

  await ctx.reply(
    "💳 <b>PAYMENT / QRIS SETTINGS</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━\n\n" +
    "🏪 <b>Merchant ID:</b> " + merchantLabel + "\n" +
    "🔐 <b>Auth GoBiz:</b> " + authLabel + "\n" +
    "📱 <b>QRIS Statis:</b> " + qrisLabel + "\n" +
    "⏱️ <b>Expiry Invoice:</b> " + expiryLabel + "\n\n" +
    "<i>Perubahan dari Admin Panel langsung aktif untuk semua order, topup, dan VPS tanpa perlu restart bot.</i>",
    { parse_mode: "HTML", reply_markup: kb },
  );
}

async function saveQrisPayload(
  ctx: AdminContext,
  payload: string,
  gateway: DynamicGoBizGateway,
  source: "text" | "photo" | "document",
): Promise<void> {
  const trimmed = payload.trim();
  try {
    dynamicPayload(trimmed, 1001);
  } catch (error: unknown) {
    await ctx.reply(
      "❌ Payload QRIS tidak valid: " + (error instanceof Error ? error.message : String(error)),
    );
    return;
  }

  await BotConfigModel.findOneAndUpdate(
    {},
    { $set: { paymentQrisStaticPayload: trimmed }, $inc: { paymentConfigVersion: 1 } },
    { upsert: true, setDefaultsOnInsert: true },
  );
  gateway.invalidate();
  ctx.session.adminAction = undefined;
  await writeAdminAudit({
    actorId: String(ctx.from?.id ?? "unknown"),
    action: "PAYMENT_QRIS_SET",
    resource: "bot_config",
    resourceId: "payment",
    metadata: { source, length: trimmed.length },
  });
  await ctx.reply("✅ QRIS statis berhasil disimpan dan diverifikasi!");
  await renderPaymentSettings(ctx);
}

export async function handlePaymentAdminAction(
  ctx: AdminContext,
  input: string,
  gateway: DynamicGoBizGateway,
): Promise<boolean> {
  const action = ctx.session.adminAction;
  if (!action || !action.type.startsWith("pay_")) return false;
  const trimmed = input.trim();

  if (action.type === "pay_merchant") {
    const isReset = ["reset", "clear", "hapus"].includes(trimmed.toLowerCase());
    if (!isReset && !/^[A-Za-z0-9._-]{3,80}$/.test(trimmed)) {
      await ctx.reply("❌ Merchant ID tidak valid. Kirim Merchant ID GoPay (atau ketik <code>reset</code>).", { parse_mode: "HTML" });
      return true;
    }
    await BotConfigModel.findOneAndUpdate(
      {},
      { $set: { paymentMerchantId: isReset ? "" : trimmed }, $inc: { paymentConfigVersion: 1 } },
      { upsert: true, setDefaultsOnInsert: true },
    );
    gateway.invalidate();
    ctx.session.adminAction = undefined;
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PAYMENT_MERCHANT_SET",
      resource: "bot_config",
      resourceId: "payment",
      metadata: { reset: isReset },
    });
    await ctx.reply(isReset ? "✅ Merchant ID di-reset ke .env." : "✅ Merchant ID berhasil diperbarui.");
    await renderPaymentSettings(ctx);
    return true;
  }

  if (action.type === "pay_gobiz_login") {
    const isReset = ["reset", "clear", "hapus"].includes(trimmed.toLowerCase());
    if (isReset) {
      await BotConfigModel.findOneAndUpdate(
        {},
        {
          $set: { paymentGobizEmail: "", paymentGobizPasswordEncrypted: "" },
          $inc: { paymentConfigVersion: 1 },
        },
        { upsert: true, setDefaultsOnInsert: true },
      );
      gateway.invalidate();
      ctx.session.adminAction = undefined;
      await writeAdminAudit({
        actorId: String(ctx.from?.id ?? "unknown"),
        action: "PAYMENT_GOBIZ_LOGIN_RESET",
        resource: "bot_config",
        resourceId: "payment",
      });
      await ctx.reply("✅ Login GoBiz (email & password) di-reset.");
      await renderPaymentSettings(ctx);
      return true;
    }

    let email = "";
    let password = "";
    if (trimmed.includes("|")) {
      const idx = trimmed.indexOf("|");
      email = trimmed.slice(0, idx).trim();
      password = trimmed.slice(idx + 1).trim();
    } else if (trimmed.includes("\n")) {
      const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      email = lines[0] ?? "";
      password = lines.slice(1).join("\n").trim();
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !password) {
      await ctx.reply(
        "❌ Format salah. Kirim dengan format:\n<code>email@domain.com | password_gobiz</code>\n(atau ketik <code>reset</code> untuk menghapus).",
        { parse_mode: "HTML" },
      );
      return true;
    }

    await BotConfigModel.findOneAndUpdate(
      {},
      {
        $set: {
          paymentGobizEmail: email,
          paymentGobizPasswordEncrypted: encryptSecret(password),
          paymentAccessTokenEncrypted: "",
        },
        $inc: { paymentConfigVersion: 1 },
      },
      { upsert: true, setDefaultsOnInsert: true },
    );
    gateway.invalidate();
    ctx.session.adminAction = undefined;
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PAYMENT_GOBIZ_LOGIN_SET",
      resource: "bot_config",
      resourceId: "payment",
      metadata: { email: maskEmail(email) },
    });
    await ctx.reply("✅ Email & password GoBiz tersimpan (dienkripsi).");
    await renderPaymentSettings(ctx);
    return true;
  }

  if (action.type === "pay_token") {
    const isReset = ["reset", "clear", "hapus"].includes(trimmed.toLowerCase());
    if (!isReset && trimmed.length < 10) {
      await ctx.reply("❌ Access token terlalu pendek. Kirim token GoPay/GoBiz yang valid (atau ketik <code>reset</code>).", { parse_mode: "HTML" });
      return true;
    }
    await BotConfigModel.findOneAndUpdate(
      {},
      {
        $set: {
          paymentAccessTokenEncrypted: isReset ? "" : encryptSecret(trimmed),
          ...(isReset ? {} : { paymentGobizEmail: "", paymentGobizPasswordEncrypted: "" }),
        },
        $inc: { paymentConfigVersion: 1 },
      },
      { upsert: true, setDefaultsOnInsert: true },
    );
    gateway.invalidate();
    ctx.session.adminAction = undefined;
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PAYMENT_TOKEN_SET",
      resource: "bot_config",
      resourceId: "payment",
      metadata: { reset: isReset },
    });
    await ctx.reply(isReset ? "✅ Access token di-reset." : "✅ Access token berhasil disimpan (dienkripsi).");
    await renderPaymentSettings(ctx);
    return true;
  }

  if (action.type === "pay_qris") {
    if (["reset", "clear", "hapus"].includes(trimmed.toLowerCase())) {
      await BotConfigModel.findOneAndUpdate(
        {},
        { $set: { paymentQrisStaticPayload: "" }, $inc: { paymentConfigVersion: 1 } },
        { upsert: true, setDefaultsOnInsert: true },
      );
      gateway.invalidate();
      ctx.session.adminAction = undefined;
      await writeAdminAudit({
        actorId: String(ctx.from?.id ?? "unknown"),
        action: "PAYMENT_QRIS_RESET",
        resource: "bot_config",
        resourceId: "payment",
      });
      await ctx.reply("✅ QRIS statis di-reset ke .env.");
      await renderPaymentSettings(ctx);
      return true;
    }
    await saveQrisPayload(ctx, trimmed, gateway, "text");
    return true;
  }

  if (action.type === "pay_expiry") {
    if (["reset", "clear", "hapus"].includes(trimmed.toLowerCase())) {
      await BotConfigModel.findOneAndUpdate(
        {},
        { $set: { paymentExpiryMinutes: null }, $inc: { paymentConfigVersion: 1 } },
        { upsert: true, setDefaultsOnInsert: true },
      );
      gateway.invalidate();
      ctx.session.adminAction = undefined;
      await ctx.reply("✅ Expiry invoice di-reset ke default .env.");
      await renderPaymentSettings(ctx);
      return true;
    }
    const minutes = Number(trimmed);
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 60) {
      await ctx.reply("❌ Masukkan angka bulat 1 sampai 60 menit (atau ketik <code>reset</code>).", { parse_mode: "HTML" });
      return true;
    }
    await BotConfigModel.findOneAndUpdate(
      {},
      { $set: { paymentExpiryMinutes: minutes }, $inc: { paymentConfigVersion: 1 } },
      { upsert: true, setDefaultsOnInsert: true },
    );
    gateway.invalidate();
    ctx.session.adminAction = undefined;
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PAYMENT_EXPIRY_SET",
      resource: "bot_config",
      resourceId: "payment",
      metadata: { minutes },
    });
    await ctx.reply("✅ Expiry invoice diubah menjadi " + minutes + " menit.");
    await renderPaymentSettings(ctx);
    return true;
  }

  return false;
}

export function registerPaymentAdminPanel(bot: Bot<AdminContext>, gateway: DynamicGoBizGateway): void {
  bot.callbackQuery("payadmin:settings", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderPaymentSettings(ctx);
  });

  bot.callbackQuery("payadmin:merchant", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = { type: "pay_merchant" };
    await ctx.reply(
      "🏪 <b>SET GOPAY MERCHANT ID</b>\n\nKirim Merchant ID GoPay/GoBiz Anda.\nKetik <code>reset</code> untuk kembali ke .env.",
      { parse_mode: "HTML" },
    );
  });

  bot.callbackQuery("payadmin:gobiz-login", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = { type: "pay_gobiz_login" };
    await ctx.reply(
      "📧 <b>SET LOGIN GOBIZ (EMAIL & PASSWORD)</b>\n\n" +
      "Kirim dengan format:\n<code>email@domain.com | password_gobiz</code>\n\n" +
      "🔒 Password dienkripsi di database dan tidak pernah ditampilkan kembali.\n" +
      "Ketik <code>reset</code> untuk menghapus.",
      { parse_mode: "HTML" },
    );
  });

  bot.callbackQuery("payadmin:token", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = { type: "pay_token" };
    await ctx.reply(
      "🔑 <b>SET GOPAY ACCESS TOKEN</b>\n\n" +
      "Kirim access token GoBiz/GoPay Anda.\n" +
      "<i>Catatan: jika ingin auto-refresh token, disarankan pakai GoBiz Email & Password.</i>\n" +
      "Ketik <code>reset</code> untuk menghapus.",
      { parse_mode: "HTML" },
    );
  });

  bot.callbackQuery("payadmin:qris", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = { type: "pay_qris" };
    await ctx.reply(
      "📱 <b>SET QRIS STATIS</b>\n\n" +
      "Anda bisa:\n" +
      "• <b>Upload foto / file gambar QRIS</b> (PNG/JPEG) langsung ke chat ini, atau\n" +
      "• <b>Paste payload QRIS statis</b> (diawali <code>000201...</code>)\n\n" +
      "Ketik <code>reset</code> untuk kembali ke .env.",
      { parse_mode: "HTML" },
    );
  });

  bot.callbackQuery("payadmin:expiry", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = { type: "pay_expiry" };
    await ctx.reply(
      "⏱️ <b>SET EXPIRY INVOICE QRIS</b>\n\nKirim durasi berlaku invoice dalam menit (1–60).\nContoh: <code>15</code>\nKetik <code>reset</code> untuk kembali ke default .env.",
      { parse_mode: "HTML" },
    );
  });

  bot.callbackQuery("payadmin:test", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Menguji koneksi GoBiz & QRIS..." });
    const result = await gateway.testConfiguration();
    await ctx.reply(
      (result.ok ? "✅ <b>TEST PAYMENT BERHASIL</b>\n\n" : "⚠️ <b>HASIL TEST PAYMENT</b>\n\n") +
      result.lines.join("\n"),
      {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard()
          .text("🔄 Test Lagi", "payadmin:test")
          .text("⬅️ Payment Settings", "payadmin:settings"),
      },
    );
  });

  bot.callbackQuery("payadmin:reset", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Mereset konfigurasi..." });
    await BotConfigModel.findOneAndUpdate(
      {},
      {
        $set: {
          paymentMerchantId: "",
          paymentGobizEmail: "",
          paymentGobizPasswordEncrypted: "",
          paymentAccessTokenEncrypted: "",
          paymentQrisStaticPayload: "",
          paymentExpiryMinutes: null,
        },
        $inc: { paymentConfigVersion: 1 },
      },
      { upsert: true, setDefaultsOnInsert: true },
    );
    gateway.invalidate();
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PAYMENT_CONFIG_RESET",
      resource: "bot_config",
      resourceId: "payment",
    });
    await ctx.reply("✅ Semua setting Payment/QRIS di Admin Panel di-reset ke .env.");
    await renderPaymentSettings(ctx);
  });

  const handleUploadedQrisFile = async (ctx: AdminContext, fileId: string, source: "photo" | "document"): Promise<void> => {
    try {
      const file = await ctx.api.getFile(fileId);
      if (!file.file_path) throw new Error("Telegram file path tidak tersedia.");
      const config = loadConfig();
      const response = await fetch(
        "https://api.telegram.org/file/bot" + config.BOT_TOKEN + "/" + file.file_path,
        { signal: AbortSignal.timeout(15_000) },
      );
      if (!response.ok) throw new Error("HTTP " + response.status);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!bytes.length || bytes.length > 10 * 1024 * 1024) {
        throw new Error("Ukuran gambar QRIS tidak valid.");
      }
      const decoded = await readQrCodeImage(bytes);
      await saveQrisPayload(ctx, decoded, gateway, source);
    } catch (error: unknown) {
      await ctx.reply(
        "❌ Gagal membaca gambar QRIS: " + (error instanceof Error ? error.message : String(error)) +
        "\nPastikan gambar QRIS jelas dan tidak terpotong, atau paste payload teksnya.",
      );
    }
  };

  bot.on("message:photo", async (ctx, next) => {
    if (ctx.session.adminAction?.type !== "pay_qris") return next();
    const config = loadConfig();
    if (!ctx.from || !config.adminTelegramIds.has(String(ctx.from.id))) return next();
    const largest = ctx.message.photo[ctx.message.photo.length - 1];
    if (!largest) return;
    await handleUploadedQrisFile(ctx, largest.file_id, "photo");
  });

  bot.on("message:document", async (ctx, next) => {
    if (ctx.session.adminAction?.type !== "pay_qris") return next();
    const config = loadConfig();
    if (!ctx.from || !config.adminTelegramIds.has(String(ctx.from.id))) return next();
    const doc = ctx.message.document;
    if (!doc) return;
    await handleUploadedQrisFile(ctx, doc.file_id, "document");
  });
}
