import { InlineKeyboard, type Bot } from "grammy";
import { BotConfigModel } from "../database/models/index.js";

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export async function sendTransactionTestimonial(
  bot: Bot<any>,
  order: {
    orderNumber: string;
    total: number;
    userId: { telegramId?: string } | unknown;
    items: Array<{ name: string; quantity: number }>;
  },
): Promise<void> {
  const config = await BotConfigModel.findOne().lean();
  if (!config?.testimonialEnabled || !config.testimonialChannel) return;

  const user = order.userId as { telegramId?: string };
  const items = order.items.map((item) => `• ${escapeHtml(item.name)} × ${item.quantity}`).join("\n");
  const buyer = user?.telegramId ? `<code>${user.telegramId.slice(0, 4)}****</code>` : "<i>Unknown</i>";

  const text =
    `🌟 <b>TRANSAKSI BERHASIL</b> 🌟\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `🛍️ <b>Produk:</b>\n${items}\n` +
    `💰 <b>Total:</b> <b>Rp${order.total.toLocaleString("id-ID")}</b>\n` +
    `🧾 <b>Order:</b> <code>#${escapeHtml(order.orderNumber)}</code>\n` +
    `👤 <b>Pembeli:</b> ${buyer}\n` +
    `⚡ <b>Status:</b> ✅ Lunas & Terkirim\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `<i>Terima kasih telah berbelanja 🙏</i>`;

  try {
    await bot.api.sendMessage(config.testimonialChannel, text, { parse_mode: "HTML" });
  } catch (error) {
    console.error("[testimonial] failed:", error);
  }
}


export interface VpsInstallTestimonialInput {
  orderNumber: string;
  imageName: string;
  region: string;
  buyerTelegramId?: string;
}

function testimonialKeyboard(link: string): InlineKeyboard | undefined {
  if (!/^https?:\\/\\//i.test(link)) return undefined;
  return new InlineKeyboard().url("🔗 Lihat Toko", link);
}

export async function sendVpsInstallTestimonial(
  bot: Bot<any>,
  input: VpsInstallTestimonialInput,
): Promise<{ sent: boolean; messageId?: number; reason?: string }> {
  const config = await BotConfigModel.findOne().lean();
  if (!config?.testimonialEnabled) return { sent: false, reason: "Testimoni otomatis sedang OFF." };
  if (!config.testimonialChannel) return { sent: false, reason: "Channel testimoni belum diatur." };

  const buyer = input.buyerTelegramId
    ? `<code>${escapeHtml(input.buyerTelegramId.slice(0, 4))}****</code>`
    : "<i>Customer</i>";
  const text =
    `🎉 <b>VPS BERHASIL DI-INSTALL</b> 🎉\\n` +
    `━━━━━━━━━━━━━━━━━━━━\\n` +
    `🖥️ <b>Image:</b> ${escapeHtml(input.imageName)}\\n` +
    `🌍 <b>Region:</b> ${escapeHtml(input.region)}\\n` +
    `🧾 <b>Order:</b> <code>#${escapeHtml(input.orderNumber)}</code>\\n` +
    `👤 <b>Pelanggan:</b> ${buyer}\\n` +
    `⚡ <b>Status:</b> ✅ READY · RDP port OPEN\\n` +
    `━━━━━━━━━━━━━━━━━━━━\\n` +
    `<i>Terima kasih telah mempercayakan instalasi VPS kepada kami 🙏</i>`;

  const message = await bot.api.sendMessage(config.testimonialChannel, text, {
    parse_mode: "HTML",
    ...(testimonialKeyboard(config.testimonialLink) ? { reply_markup: testimonialKeyboard(config.testimonialLink) } : {}),
  });
  return { sent: true, messageId: message.message_id };
}

export async function sendVpsInstallTestimonialPreview(
  bot: Bot<any>,
): Promise<{ messageId: number; chatId: string }> {
  const config = await BotConfigModel.findOne().lean();
  if (!config?.testimonialChannel) {
    throw new Error("Channel testimoni belum diatur. Atur dulu lewat tombol Set Testimoni.");
  }

  const text =
    `🧪 <b>TESTIMONI VPS — PESAN SIMULASI</b>\\n` +
    `━━━━━━━━━━━━━━━━━━━━\\n` +
    `🎉 <b>VPS BERHASIL DI-INSTALL</b>\\n` +
    `🖥️ <b>Image:</b> Windows Server (Contoh)\\n` +
    `🌍 <b>Region:</b> Singapore (Contoh)\\n` +
    `🧾 <b>Order:</b> <code>#TEST-VPS</code>\\n` +
    `👤 <b>Pelanggan:</b> <code>TEST****</code>\\n` +
    `⚡ <b>Status:</b> ✅ READY · RDP port OPEN\\n` +
    `━━━━━━━━━━━━━━━━━━━━\\n` +
    `<i>Ini pesan uji coba dari Admin Panel. Bukan transaksi atau instalasi VPS sungguhan.</i>`;

  const keyboard = testimonialKeyboard(config.testimonialLink);
  const message = await bot.api.sendMessage(config.testimonialChannel, text, {
    parse_mode: "HTML",
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });
  return { messageId: message.message_id, chatId: config.testimonialChannel };
}
