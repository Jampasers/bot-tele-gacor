import { Worker } from "bullmq";
import { Redis } from "ioredis";
import { Bot, InlineKeyboard } from "grammy";
import type { AdminContext } from "../../modules/admin/panel.js";
import { OrderModel, PaymentModel, FulfillmentModel, ProductModel } from "../../database/models/index.js";
import { StoreProvider, fulfillPaidOrder } from "../../modules/fulfillments/provider.js";
import { createWorker, type QueuePayload } from "../queues/index.js";
import { sendTransactionTestimonial } from "../../services/testimonial-channel.js";

function formatPrice(amount: number): string {
  return new Intl.NumberFormat("id-ID", { style: "currency", currency: "IDR", maximumFractionDigits: 0 }).format(amount);
}

function formatDate(date: Date): string {
  return new Intl.DateTimeFormat("id-ID", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(date);
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function startFulfillmentWorker(connection: Redis, bot: Bot<AdminContext>): Worker<QueuePayload> {
  const provider = new StoreProvider(async (message) => {
    for (const adminId of (await import("../../config/env.js")).loadConfig().adminTelegramIds) {
      await bot.api.sendMessage(Number(adminId), "🤖 GPT PROVIDER\n\n" + message);
    }
  });
  return createWorker({ name: "order-fulfillment", connection, concurrency: 2, processor: async (payload) => {
    if (!("orderId" in payload)) return;
    const result = await fulfillPaidOrder(payload.orderId, provider);
    if (!result) return;
    const order = await OrderModel.findById(payload.orderId).populate("userId", "telegramId firstName username").lean();
    const user = order?.userId as unknown as { telegramId?: string; firstName?: string; username?: string } | undefined;
    if (!order || !user?.telegramId) return;
    const resultText = result.join("\n\n");
    const qtyText = order.items.length === 1 && order.items[0]?.quantity > 1
      ? ` (${order.items[0].quantity} item)`
      : "";
    const itemLines = order.items.map((item) =>
      `📦 <b>Produk:</b> ${escapeHtml(item.name)}${item.quantity > 1 ? ` (${item.quantity} item)` : ""}\n` +
      `🔢 <b>Jumlah:</b> ${item.quantity} item`
    ).join("\n\n");

    const successCaption =
      `🎉 <b>Pembelian Berhasil & Lunas!</b>\n` +
      `${"─".repeat(30)}\n\n` +
      itemLines + `\n` +
      `🆔 <b>Order ID:</b> <code>${escapeHtml(order.orderNumber)}</code>\n` +
      `💰 <b>Total Harga:</b> ${formatPrice(order.total)}\n` +
      `📅 <b>Waktu:</b> ${formatDate(order.createdAt)}\n\n` +
      `🔑 <b>DATA PRODUK / AKUN${qtyText}:</b>\n` +
      `<code>${escapeHtml(resultText || "—")}</code>\n\n` +
      `⚠️ <i>Harap simpan data di atas. Kamu juga bisa melihatnya kapan saja di menu Riwayat Pesanan.</i>`;

    const keyboard = new InlineKeyboard()
      .text("📜 Riwayat Pesanan", "orders")
      .row()
      .text("🛍️ Belanja Lagi", "catalog");

    await bot.api.sendMessage(Number(user.telegramId), successCaption, {
      parse_mode: "HTML",
      reply_markup: keyboard,
    });
    const productDocs = await ProductModel.find({ _id: { $in: order.items.map((item) => item.productId) } }).select("category").lean();
    const category = [...new Set(productDocs.map((product) => product.category).filter(Boolean))].join(", ");
    void sendTransactionTestimonial(bot, { ...order, category, userId: user }).catch((error) => console.error("[testimonial] failed:", error));
  } });
}

export function startNotificationWorker(connection: Redis, bot: Bot<AdminContext>): Worker<QueuePayload> {
  return createWorker({ name: "notification", connection, concurrency: 5, processor: async (payload) => {
    if (!("telegramId" in payload) || !/^\d+$/.test(payload.telegramId)) return;
    await bot.api.sendMessage(Number(payload.telegramId), payload.text);
  } });
}

export async function retryFailedFulfillment(orderId: string): Promise<boolean> {
  const fulfillment = await FulfillmentModel.findOne({ orderId, status: "FAILED" }).lean();
  const order = await OrderModel.findOne({ _id: orderId, status: "FAILED" }).lean();
  if (!fulfillment || !order) return false;
  const session = await OrderModel.startSession();
  try {
    let retried = false;
    await session.withTransaction(async () => {
      const updatedOrder = await OrderModel.updateOne({ _id: orderId, status: "FAILED" }, { $set: { status: "PAID" } }, { session });
      const updatedFulfillment = await FulfillmentModel.updateOne({ orderId, status: "FAILED" }, { $set: { status: "PENDING", error: undefined } }, { session });
      retried = updatedOrder.modifiedCount === 1 && updatedFulfillment.modifiedCount === 1;
    });
    return retried;
  } finally {
    await session.endSession();
  }
}

export async function expirePendingInvoices(): Promise<number> {
  const expired = await PaymentModel.find({ status: "PENDING", expiresAt: { $lte: new Date() } }).select("_id orderId").lean();
  await PaymentModel.updateMany({ _id: { $in: expired.map((payment) => payment._id) }, status: "PENDING" }, { $set: { status: "EXPIRED" } });
  await OrderModel.updateMany({ _id: { $in: expired.map((payment) => payment.orderId) }, status: "PENDING_PAYMENT" }, { $set: { status: "EXPIRED" } });
  return expired.length;
}
