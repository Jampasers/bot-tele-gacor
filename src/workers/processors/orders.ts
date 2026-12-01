import { Worker } from "bullmq";
import { Redis } from "ioredis";
import { Bot } from "grammy";
import { OrderModel, FulfillmentModel } from "../../database/models/index.js";
import { InternalStockProvider, fulfillPaidOrder } from "../../modules/fulfillments/provider.js";
import { createWorker, type QueuePayload } from "../queues/index.js";

export function startFulfillmentWorker(connection: Redis, bot: Bot): Worker<QueuePayload> {
  const provider = new InternalStockProvider();
  return createWorker({ name: "order-fulfillment", connection, concurrency: 2, processor: async (payload) => {
    if (!("orderId" in payload)) return;
    const result = await fulfillPaidOrder(payload.orderId, provider);
    if (!result) return;
    const order = await OrderModel.findById(payload.orderId).populate("userId", "telegramId").lean();
    const user = order?.userId as unknown as { telegramId?: string } | undefined;
    if (!order || !user?.telegramId) return;
    await bot.api.sendMessage(Number(user.telegramId), `Pembayaran berhasil dan pesanan #${order.orderNumber} telah dipenuhi. Hasil: ${result.join("\n")}`);
  } });
}

export function startNotificationWorker(connection: Redis, bot: Bot): Worker<QueuePayload> {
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
      if (updatedOrder.modifiedCount !== 1) return;
      const updatedFulfillment = await FulfillmentModel.updateOne({ orderId, status: "FAILED" }, { $set: { status: "PENDING", error: undefined } }, { session });
      if (updatedFulfillment.modifiedCount !== 1) throw new Error("Failed fulfillment changed during retry");
      retried = true;
    });
    return retried;
  } finally {
    await session.endSession();
  }
}

export { expirePendingInvoices } from "../../modules/orders/invoice-expiration.js";
