import { InlineKeyboard, InputFile, type Bot } from "grammy";
import { BotConfigModel } from "../database/models/index.js";
import type { AdminContext } from "../modules/admin/panel.js";
import { ReceiptService } from "./receipt.js";

export interface BuyerInfo {
  telegramId: string | number;
  firstName?: string;
  username?: string;
}

export interface DigitalTestimonialData {
  orderId: string;
  productName: string;
  category?: string;
  quantity: number;
  totalPrice: number;
  buyer: BuyerInfo;
  method?: string;
  date?: Date;
}

interface VpsInstallTestimonialInput {
  orderNumber: string;
  imageName: string;
  region?: string;
  price: number;
  buyer?: BuyerInfo;
  date?: Date;
}

interface TestimonialConfig {
  testimonialEnabled?: boolean;
  testimonialChannel?: string;
  testimonialLink?: string;
}

const botUsernameCache = new WeakMap<object, string>();

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function formatPrice(amount: number): string {
  return new Intl.NumberFormat("id-ID", {
    style: "currency",
    currency: "IDR",
    maximumFractionDigits: 0,
  }).format(amount);
}

function formatDateWIB(date: Date = new Date()): string {
  return new Intl.DateTimeFormat("id-ID", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date) + " WIB";
}

function maskId(id: string | number): string {
  const value = String(id).trim();
  if (value.length <= 4) return value.slice(0, 1) + "***";
  return value.slice(0, 4) + "*".repeat(Math.min(4, Math.max(2, value.length - 4)));
}

function formatBuyerHtml(buyer: BuyerInfo): string {
  const name = escapeHtml(buyer.firstName?.trim() || "Pelanggan");
  const handle = buyer.username ? " (@" + escapeHtml(buyer.username) + ")" : "";
  return name + handle + " (ID: <code>" + maskId(buyer.telegramId) + "</code>)";
}

function formatBuyerPlain(buyer: BuyerInfo): string {
  const name = buyer.firstName?.trim() || "Pelanggan";
  const handle = buyer.username ? " (@" + buyer.username + ")" : "";
  return name + handle + " (" + maskId(buyer.telegramId) + ")";
}

async function getConfig(): Promise<TestimonialConfig> {
  return (await BotConfigModel.findOne().lean()) ?? {};
}

async function getBotUsername(bot: Bot<any>): Promise<string | undefined> {
  const cached = botUsernameCache.get(bot.api);
  if (cached) return cached;
  try {
    const me = await bot.api.getMe();
    if (me.username) {
      botUsernameCache.set(bot.api, me.username);
      return me.username;
    }
  } catch (error) {
    console.warn("[testimonial] getMe failed:", error instanceof Error ? error.message : String(error));
  }
  return undefined;
}

function testimonialKeyboard(username: string | undefined, destination: "catalog" | "vps" | "home"): InlineKeyboard | undefined {
  if (!username) return undefined;
  const keyboard = new InlineKeyboard();
  if (destination === "home") {
    keyboard.url("🛒 Kunjungi Bot", "https://t.me/" + username);
  } else {
    keyboard.url(
      destination === "vps" ? "🖥️ Sewa VPS di Bot" : "🛒 Beli di Bot Sekarang",
      "https://t.me/" + username + "?start=" + destination,
    );
  }
  return keyboard;
}

async function sendReceiptOrText(
  bot: Bot<any>,
  channel: string,
  text: string,
  receipt: {
    orderId: string;
    method?: string;
    product: string;
    category?: string;
    date: string;
    totalIdr: number;
    status: string;
    buyerName: string;
  },
  destination: "catalog" | "vps" | "home",
): Promise<number> {
  const username = await getBotUsername(bot);
  const keyboard = testimonialKeyboard(username, destination);
  try {
    const buffer = await ReceiptService.generateReceiptBuffer({
      ...receipt,
      brandTitle: username ? "@" + username : undefined,
    });
    const message = await bot.api.sendPhoto(
      channel,
      new InputFile(buffer, "struk-" + receipt.orderId + ".png"),
      {
        caption: text,
        parse_mode: "HTML",
        ...(keyboard ? { reply_markup: keyboard } : {}),
      },
    );
    return message.message_id;
  } catch (error) {
    console.warn("[testimonial] receipt upload failed, using text fallback:", error instanceof Error ? error.message : String(error));
    const message = await bot.api.sendMessage(channel, text, {
      parse_mode: "HTML",
      ...(keyboard ? { reply_markup: keyboard } : {}),
    });
    return message.message_id;
  }
}

export async function sendDigitalPurchaseTestimonial(
  bot: Bot<any>,
  data: DigitalTestimonialData,
  options: { force?: boolean } = {},
): Promise<{ sent: boolean; messageId?: number; reason?: string }> {
  const config = await getConfig();
  const channel = config.testimonialChannel?.trim();
  if (!channel) return { sent: false, reason: "Channel testimoni belum diatur." };
  if (!options.force && !config.testimonialEnabled) return { sent: false, reason: "Testimoni otomatis sedang OFF." };

  const quantity = Math.max(1, Math.trunc(data.quantity));
  const quantityText = quantity > 1 ? " (" + quantity + "x)" : "";
  const categoryLine = data.category ? "📂 <b>Kategori:</b> " + escapeHtml(data.category) + "\n" : "";
  const formattedBuyer = formatBuyerHtml(data.buyer);
  const formattedDate = formatDateWIB(data.date || new Date());
  const product = escapeHtml(data.productName);
  const text =
    "🌟 <b>TESTIMONI PEMBELIAN BERHASIL</b> 🌟\n" +
    "━━━━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "👤 <b>Pembeli:</b> " + formattedBuyer + "\n" +
    "📦 <b>Produk:</b> <b>" + product + quantityText + "</b>\n" +
    categoryLine +
    "🔢 <b>Jumlah:</b> " + quantity + " item\n" +
    "💰 <b>Total Transaksi:</b> <b>" + formatPrice(data.totalPrice) + "</b>\n" +
    "🆔 <b>Order ID:</b> <code>" + escapeHtml(data.orderId) + "</code>\n" +
    "📅 <b>Waktu:</b> " + formattedDate + "\n" +
    "⚡ <b>Status:</b> ✅ <b>Lunas &amp; Terkirim Otomatis</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "<i>✨ Pesanan diproses instan 24/7 oleh sistem bot. Terima kasih telah berbelanja! 🙏</i>";

  try {
    const messageId = await sendReceiptOrText(bot, channel, text, {
      orderId: data.orderId,
      method: data.method || "Saldo / QRIS",
      product: data.productName + quantityText,
      category: data.category,
      date: formattedDate,
      totalIdr: data.totalPrice,
      status: "PAID",
      buyerName: formatBuyerPlain(data.buyer),
    }, "catalog");
    return { sent: true, messageId: messageId };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error("[testimonial] failed:", reason);
    return { sent: false, reason: reason };
  }
}

export async function sendTransactionTestimonial(
  bot: Bot<any>,
  order: {
    orderNumber: string;
    total: number;
    createdAt?: Date;
    category?: string;
    userId: { telegramId?: string; firstName?: string; username?: string } | unknown;
    items: Array<{ name: string; quantity: number }>;
  },
): Promise<void> {
  const user = order.userId as BuyerInfo | undefined;
  if (!user?.telegramId) return;
  const quantity = order.items.reduce((sum, item) => sum + Math.max(0, item.quantity), 0);
  const productName = order.items
    .map((item) => item.name + (item.quantity > 1 ? " (x" + item.quantity + ")" : ""))
    .join("\n• ");
  const result = await sendDigitalPurchaseTestimonial(bot, {
    orderId: order.orderNumber,
    productName: productName,
    category: order.category || undefined,
    quantity: quantity,
    totalPrice: order.total,
    method: "QRIS OTOMATIS",
    buyer: {
      telegramId: user.telegramId,
      firstName: user.firstName,
      username: user.username,
    },
    date: order.createdAt,
  });
  if (!result.sent && result.reason) console.warn("[testimonial] not sent:", result.reason);
}

export async function sendVpsInstallTestimonial(
  bot: Bot<any>,
  input: VpsInstallTestimonialInput,
): Promise<{ sent: boolean; messageId?: number; reason?: string }> {
  const config = await getConfig();
  const channel = config.testimonialChannel?.trim();
  if (!config.testimonialEnabled) return { sent: false, reason: "Testimoni otomatis sedang OFF." };
  if (!channel) return { sent: false, reason: "Channel testimoni belum diatur." };

  const buyer = input.buyer ? formatBuyerHtml(input.buyer) : "<i>Pelanggan</i>";
  const formattedDate = formatDateWIB(input.date || new Date());
  const safeImage = escapeHtml(input.imageName || "-");
  const safeRegion = escapeHtml(input.region || "-");
  const text =
    "🌟 <b>TESTIMONI JASA INSTALL VPS BERHASIL</b> 🌟\n" +
    "━━━━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "👤 <b>Pembeli:</b> " + buyer + "\n" +
    "🏷️ <b>Layanan:</b> <b>Jasa Install OS</b>\n" +
    "🖥️ <b>Paket Spek:</b> <b>Jasa Install VPS</b>\n" +
    "📍 <b>Region:</b> <code>" + safeRegion + "</code>\n" +
    "💿 <b>Sistem Operasi:</b> <code>" + safeImage + "</code>\n" +
    "💰 <b>Total Transaksi:</b> <b>" + formatPrice(input.price) + "</b>\n" +
    "💳 <b>Metode Pembayaran:</b> <code>QRIS OTOMATIS</code>\n" +
    "🆔 <b>Order ID:</b> <code>" + escapeHtml(input.orderNumber) + "</code>\n" +
    "📅 <b>Waktu:</b> " + formattedDate + "\n" +
    "⚡ <b>Status:</b> ✅ <b>Selesai &amp; Siap Digunakan</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "<i>✨ Layanan selesai diproses otomatis oleh sistem bot. Terima kasih atas kepercayaannya! 🙏</i>";

  try {
    const messageId = await sendReceiptOrText(bot, channel, text, {
      orderId: input.orderNumber,
      method: "QRIS OTOMATIS",
      product: input.imageName + " — Jasa Install VPS",
      category: "Jasa Install VPS",
      date: formattedDate,
      totalIdr: input.price,
      status: "SUCCESS",
      buyerName: input.buyer ? formatBuyerPlain(input.buyer) : "Pelanggan",
    }, "vps");
    return { sent: true, messageId: messageId };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error("[vps-testimonial] failed:", reason);
    return { sent: false, reason: reason };
  }
}

/** Deliberately has no fields for the IP, login or provider account. */
export async function sendCloudVpsTestimonial(
  bot: Bot<AdminContext>,
  input: { orderNumber: string; spec: string; osName: string; region: string; days: number; price: number; method: string; buyer?: BuyerInfo; date?: Date },
): Promise<{ sent: boolean; messageId?: number; reason?: string }> {
  const config = await getConfig();
  const channel = config.testimonialChannel?.trim();
  if (!config.testimonialEnabled) return { sent: false, reason: "Testimoni otomatis sedang OFF." };
  if (!channel) return { sent: false, reason: "Channel testimoni belum diatur." };

  const formattedDate = formatDateWIB(input.date || new Date());
  const text =
    "🌟 <b>TESTIMONI PEMBELIAN VPS/RDP BERHASIL</b> 🌟\n" +
    "━━━━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "👤 <b>Pembeli:</b> " + (input.buyer ? formatBuyerHtml(input.buyer) : "<i>Pelanggan</i>") + "\n" +
    "🏷️ <b>Layanan:</b> <b>Sewa VPS/RDP</b>\n" +
    "🖥️ <b>Paket Spek:</b> <b>" + escapeHtml(input.spec) + "</b>\n" +
    "📍 <b>Region:</b> <code>" + escapeHtml(input.region) + "</code>\n" +
    "💿 <b>Sistem Operasi:</b> <code>" + escapeHtml(input.osName) + "</code>\n" +
    "⏱️ <b>Durasi:</b> " + input.days + " hari\n" +
    "💰 <b>Total Transaksi:</b> <b>" + formatPrice(input.price) + "</b>\n" +
    "💳 <b>Metode Pembayaran:</b> <code>" + escapeHtml(input.method) + "</code>\n" +
    "🆔 <b>Order ID:</b> <code>" + escapeHtml(input.orderNumber) + "</code>\n" +
    "📅 <b>Waktu:</b> " + formattedDate + "\n" +
    "⚡ <b>Status:</b> ✅ <b>Selesai &amp; Siap Digunakan</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "<i>✨ Server dibuat otomatis oleh sistem bot. Terima kasih atas kepercayaannya! 🙏</i>";

  try {
    const messageId = await sendReceiptOrText(bot, channel, text, {
      orderId: input.orderNumber,
      method: input.method,
      product: input.osName + " — " + input.spec,
      category: "Sewa VPS/RDP",
      date: formattedDate,
      totalIdr: input.price,
      status: "SUCCESS",
      buyerName: input.buyer ? formatBuyerPlain(input.buyer) : "Pelanggan",
    }, "vps");
    return { sent: true, messageId };
  } catch (error) {
    return { sent: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function sendTestTestimonial(
  bot: Bot<any>,
): Promise<{ success: boolean; channel?: string; messageId?: number; error?: string }> {
  const config = await getConfig();
  const channel = config.testimonialChannel?.trim();
  if (!channel) {
    return {
      success: false,
      error: "Channel testimoni belum diatur. Silakan atur username atau ID channel terlebih dahulu.",
    };
  }

  const formattedDate = formatDateWIB(new Date());
  const testOrderId = "TEST-" + Date.now();
  const text =
    "🧪 <b>UJI COBA TESTIMONI TRANSAKSI</b> 🧪\n" +
    "━━━━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "👤 <b>Pembeli:</b> Pelanggan Uji Coba (ID: <code>1234****</code>)\n" +
    "📦 <b>Produk:</b> <b>Netflix Premium UHD (1 Bulan)</b>\n" +
    "📂 <b>Kategori:</b> Streaming &amp; Hiburan\n" +
    "🔢 <b>Jumlah:</b> 1 item\n" +
    "💰 <b>Total Transaksi:</b> <b>Rp 25.000</b>\n" +
    "🆔 <b>Order ID:</b> <code>" + testOrderId + "</code>\n" +
    "📅 <b>Waktu:</b> " + formattedDate + "\n" +
    "⚡ <b>Status:</b> ✅ <b>Lunas &amp; Terkirim Otomatis</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "<i>ℹ️ Ini adalah pesan tes struk &amp; konfigurasi dari Admin Panel bot.</i>";

  try {
    const messageId = await sendReceiptOrText(bot, channel, text, {
      orderId: testOrderId,
      method: "QRIS / Saldo",
      product: "Netflix Premium UHD (1 Bulan) (x1)",
      category: "Streaming & Hiburan",
      date: formattedDate,
      totalIdr: 25000,
      status: "PAID",
      buyerName: "Pelanggan Uji Coba (1234****)",
    }, "home");
    return { success: true, channel: channel, messageId: messageId };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { success: false, channel: channel, error: reason };
  }
}

export async function sendVpsInstallTestimonialPreview(
  bot: Bot<any>,
): Promise<{ messageId: number; chatId: string }> {
  const result = await sendTestTestimonial(bot);
  if (!result.success || !result.messageId || !result.channel) {
    throw new Error(result.error || "Gagal mengirim pesan testimoni uji coba.");
  }
  return { messageId: result.messageId, chatId: result.channel };
}
