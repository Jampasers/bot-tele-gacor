import type { Bot } from "grammy";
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
