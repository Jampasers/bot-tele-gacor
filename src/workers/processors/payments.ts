import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { PaymentModel, OrderModel, UserModel, DigitalStockModel, PromoCodeModel } from "../../database/models/index.js";
import type { GoBizGateway } from "../../integrations/payment/gobiz.js";
import { applySettlement } from "../../modules/payments/apply-settlement.js";
import { logger } from "../../shared/logger.js";
import { createWorker, type QueuePayload } from "../queues/index.js";

export async function schedulePaymentPolling(queue: Queue<QueuePayload>, intervalMs: number): Promise<void> {
  await queue.add("poll-pending-payments", { task: "poll" }, { repeat: { every: intervalMs }, jobId: "poll-pending-payments" });
}

export function startPaymentVerificationWorker(connection: Redis, gateway: GoBizGateway, enqueueFulfillment: (orderId: string) => Promise<void>): Worker<QueuePayload> {
  return createWorker({ name: "payment-verification", connection, concurrency: 4, processor: async (payload) => {
    if (!("task" in payload) || payload.task !== "poll") return;
    const payments = await PaymentModel.find({ status: "PENDING" }).sort({ createdAt: 1 }).limit(20);
    for (const payment of payments) {
      if (payment.expiresAt.getTime() <= Date.now()) {
        await PaymentModel.updateOne({ _id: payment._id, status: "PENDING" }, { $set: { status: "EXPIRED" } });
        await DigitalStockModel.updateMany({ orderId: payment.orderId, status: "RESERVED" }, { $set: { status: "AVAILABLE" }, $unset: { orderId: 1, reservedAt: 1 } });
        await OrderModel.updateOne({ _id: payment.orderId, status: "PENDING_PAYMENT" }, { $set: { status: "EXPIRED" } });
        continue;
      }
      const settlement = await gateway.getPaymentStatus({ amount: payment.amount, createdAt: payment.createdAt, expiresAt: payment.expiresAt, merchantId: payment.merchantId });
      if (!settlement) continue;
      const order = await OrderModel.findById(payment.orderId).select("userId").lean();
      const owner = order ? await UserModel.findById(order.userId).select("telegramId").lean() : null;
      if (!owner?.telegramId) {
        logger.error({ orderId: String(payment.orderId) }, "Payment order owner is missing");
        continue;
      }
      const applied = await applySettlement({
        paymentId: String(payment._id),
        orderId: String(payment.orderId),
        telegramId: owner.telegramId,
        transactionId: settlement.transactionId,
        settlement,
      });
      if (applied) await enqueueFulfillment(String(payment.orderId));
    }
  } });
}

export function startRecoveryWorker(connection: Redis, enqueueFulfillment: (orderId: string) => Promise<void>): Worker<QueuePayload> {
  return createWorker({ name: "order-recovery", connection, processor: async (payload) => {
    if (!("task" in payload) || payload.task !== "recover") return;
    const stranded = await OrderModel.find({ status: "PAID" }).select("_id").limit(100).lean();
    for (const order of stranded) await enqueueFulfillment(String(order._id));
  } });
}

export function reportWorkerFailure(error: Error): void {
  logger.error({ err: error }, "Background worker failed");
}
