import { Worker } from "bullmq";
import { Redis } from "ioredis";
import { Bot } from "grammy";
import type { AdminContext } from "../../modules/admin/panel.js";
import { OrderModel, PaymentModel, FulfillmentModel } from "../../database/models/index.js";
import { StoreProvider, fulfillPaidOrder } from "../../modules/fulfillments/provider.js";
import { createWorker, type QueuePayload } from "../queues/index.js";
import { sendTransactionTestimonial } from "../../services/testimonial-channel.js";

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
    const user = order?.userId as unknown as { telegramId?: string } | undefined;
    if (!order || !user?.telegramId) return;
    await bot.api.sendMessage(Number(user.telegramId), `Pembayaran berhasil dan pesanan #${order.orderNumber} telah dipenuhi. Hasil: ${result.join("\n")}`);
    void sendTransactionTestimonial(bot, order).catch((error) => console.error("[testimonial] failed:", error));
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
