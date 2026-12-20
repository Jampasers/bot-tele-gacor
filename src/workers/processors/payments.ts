import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import {
  PaymentModel,
  OrderModel,
  UserModel,
  DigitalStockModel,
  VpsInstallOrderModel,
} from "../../database/models/index.js";
import type { PaymentGateway } from "../../integrations/payment/gobiz.js";
import {
  applySettlement,
  applyTopupSettlement,
  applyVpsQrisSettlement,
} from "../../modules/payments/apply-settlement.js";
import { applyCloudSettlement, cancelUnpaidCloudOrder } from "../../cloud/orders.js";
import { logger } from "../../shared/logger.js";
import { doTokenVault } from "../../vps/doTokenVault.js";
import { createWorker, type QueuePayload } from "../queues/index.js";

export interface PaymentWorkerCallbacks {
  enqueueFulfillment: (orderId: string) => Promise<void>;
  enqueueVpsInstall?: (vpsOrderId: string) => Promise<void>;
  enqueueCloudServer?: (serverId: string) => Promise<void>;
  notifyUser?: (telegramId: string, htmlMessage: string) => Promise<void>;
}

export async function schedulePaymentPolling(queue: Queue<QueuePayload>, intervalMs: number): Promise<void> {
  await queue.add("poll-pending-payments", { task: "poll" }, { repeat: { every: intervalMs }, jobId: "poll-pending-payments" });
}

export function startPaymentVerificationWorker(
  connection: Redis,
  gateway: PaymentGateway,
  callbacks: PaymentWorkerCallbacks | ((orderId: string) => Promise<void>),
): Worker<QueuePayload> {
  const hooks: PaymentWorkerCallbacks = typeof callbacks === "function"
    ? { enqueueFulfillment: callbacks }
    : callbacks;

  return createWorker({
    name: "payment-verification",
    connection,
    concurrency: 4,
    processor: async (payload) => {
      if (!("task" in payload) || payload.task !== "poll") return;
      const payments = await PaymentModel.find({ status: "PENDING" }).sort({ createdAt: 1 }).limit(30);
      for (const payment of payments) {
        const kind = payment.kind ?? "ORDER";
        if (payment.expiresAt.getTime() <= Date.now()) {
          if (kind === "CLOUD") {
            await cancelUnpaidCloudOrder(String(payment._id), "EXPIRED");
            continue;
          }
          await PaymentModel.updateOne({ _id: payment._id, status: "PENDING" }, { $set: { status: "EXPIRED" } });
          if (kind === "ORDER") {
            await DigitalStockModel.updateMany(
              { orderId: payment.orderId, status: "RESERVED" },
              { $set: { status: "AVAILABLE" }, $unset: { orderId: 1, reservedAt: 1 } },
            );
            await OrderModel.updateOne({ _id: payment.orderId, status: "PENDING_PAYMENT" }, { $set: { status: "EXPIRED" } });
          } else if (kind === "VPS" && payment.vpsOrderId) {
            await VpsInstallOrderModel.updateOne(
              { _id: payment.vpsOrderId, status: "PENDING_PAYMENT" },
              { $set: { status: "CANCELLED", currentStep: "expired" } },
            );
            if (payment.telegramId) {
              doTokenVault.delete(payment.telegramId, String(payment.vpsOrderId));
            }
          }
          continue;
        }

        let settlement: Awaited<ReturnType<PaymentGateway["getPaymentStatus"]>>;
        try {
          settlement = await gateway.getPaymentStatus({
            amount: payment.amount,
            createdAt: payment.createdAt,
            expiresAt: payment.expiresAt,
            merchantId: payment.merchantId,
          });
        } catch (error: unknown) {
          logger.warn({ err: error, paymentId: String(payment._id), kind }, "GoBiz settlement poll failed");
          continue;
        }
        if (!settlement) continue;

        if (kind === "TOPUP") {
          const telegramId = payment.telegramId;
          if (!telegramId) {
            logger.error({ paymentId: String(payment._id) }, "Topup payment is missing telegramId");
            continue;
          }
          const result = await applyTopupSettlement({
            paymentId: String(payment._id),
            telegramId,
            transactionId: settlement.transactionId,
            settlement,
          });
          if (result.applied && hooks.notifyUser) {
            await hooks.notifyUser(
              telegramId,
              "✅ <b>TOPUP BERHASIL!</b>\n\n" +
              "🧾 Ref: <code>" + payment.providerReference + "</code>\n" +
              "💵 Saldo masuk: <b>+Rp" + result.creditedAmount.toLocaleString("id-ID") + "</b>\n" +
              "💰 Saldo sekarang: <b>Rp" + result.newBalance.toLocaleString("id-ID") + "</b>",
            ).catch(() => undefined);
          }
          continue;
        }

        if (kind === "CLOUD") {
          const serverId = await applyCloudSettlement({ paymentId: String(payment._id), transactionId: settlement.transactionId, settlement });
          // If enqueueing fails the minute sweep picks the server up; the payment itself is already committed.
          if (serverId) await hooks.enqueueCloudServer?.(serverId);
          continue;
        }

        if (kind === "VPS") {
          const telegramId = payment.telegramId;
          const vpsOrderId = payment.vpsOrderId ? String(payment.vpsOrderId) : "";
          if (!telegramId || !vpsOrderId) {
            logger.error({ paymentId: String(payment._id) }, "VPS payment is missing telegramId or vpsOrderId");
            continue;
          }
          const applied = await applyVpsQrisSettlement({
            paymentId: String(payment._id),
            vpsOrderId,
            telegramId,
            transactionId: settlement.transactionId,
            settlement,
          });
          if (applied) {
            if (hooks.enqueueVpsInstall) {
              await hooks.enqueueVpsInstall(vpsOrderId);
            }
            if (hooks.notifyUser) {
              await hooks.notifyUser(
                telegramId,
                "✅ <b>Pembayaran VPS terkonfirmasi!</b>\n\n" +
                "🧾 Order: <code>" + payment.providerReference + "</code>\n" +
                "🚀 Proses VPS dimulai otomatis. Progress akan dikirim ke sini.",
              ).catch(() => undefined);
            }
          }
          continue;
        }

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
        if (applied) await hooks.enqueueFulfillment(String(payment.orderId));
      }
    },
  });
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
