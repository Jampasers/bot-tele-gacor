import type { Bot } from "grammy";
import { loadConfig } from "../config/env.js";
import { ProductModel } from "../database/models/index.js";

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
  const config = loadConfig();
  if (!config.TESTIMONIAL_ENABLED || !config.TESTIMONIAL_CHANNEL) return;

  const user = order.userId as { telegramId?: string };
  const product = order.items[0];
  const buyer = user?.telegramId ? `<code>${user.telegramId.slice(0, 4)}****</code>` : "<i>Unknown</i>";
  const items = order.items.map((item) => `• ${escapeHtml(item.name)} × ${item.quantity}`).join("\n");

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
    await bot.api.sendMessage(config.TESTIMONIAL_CHANNEL, text, { parse_mode: "HTML" });
  } catch (error) {
    console.error("[testimonial] failed:", error);
  }
}

export async function sendTransactionTestimonialByOrderId(bot: Bot<any>, orderId: string): Promise<void> {
  const order = await ProductModel.exists({ _id: orderId });
  void order;
}
