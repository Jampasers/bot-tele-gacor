import mongoose from "mongoose";
import { PaymentModel, OrderModel, UserModel, WalletLedgerModel, AuditLogModel, PromoCodeModel } from "../../database/models/index.js";
import { logger } from "../../shared/logger.js";
import type { Settlement } from "./settlement.js";

export async function applySettlement(input: {
  paymentId: string;
  orderId: string;
  telegramId: string;
  transactionId: string;
  settlement: Settlement;
}): Promise<boolean> {
  const session = await mongoose.startSession();
  try {
    let applied = false;
    await session.withTransaction(async () => {
      const payment = await PaymentModel.findOneAndUpdate(
        { _id: input.paymentId, status: "PENDING", amount: input.settlement.amount, merchantId: input.settlement.merchantId },
        { $set: { status: "PAID", paidAt: new Date(input.settlement.paidAt), providerTransactionId: input.transactionId } },
        { new: true, session },
      );
      if (!payment) return;
      const order = await OrderModel.findOneAndUpdate(
        { _id: input.orderId, status: "PENDING_PAYMENT" },
        { $set: { status: "PAID" } },
        { new: true, session },
      );
      if (!order) throw new Error("Paid payment has no pending order");
      const bonus = payment.uniqueCode;
      if (bonus > 0) {
        await UserModel.updateOne({ telegramId: input.telegramId }, { $inc: { balance: bonus } }, { session });
        await WalletLedgerModel.create([{ telegramId: input.telegramId, paymentId: payment._id, amount: bonus, kind: "UNIQUE_CODE_CREDIT" }], { session });
      }
      if (order.promoCode) {
        await PromoCodeModel.findOneAndUpdate(
          { code: order.promoCode, isActive: true, usedCount: { $lt: 1_000_000 } },
          { $inc: { usedCount: 1 }, $addToSet: { usedBy: input.telegramId } },
          { session },
        );
      }
      await AuditLogModel.create([{ actorId: "gobiz", action: "PAYMENT_SETTLED", resource: "order", resourceId: String(order._id), metadata: { transactionId: input.transactionId, amount: payment.amount } }], { session });
      applied = true;
    });
    return applied;
  } catch (error: unknown) {
    if (isDuplicateKey(error)) return false;
    logger.error({ err: error, paymentId: input.paymentId }, "Settlement transaction failed");
    throw error;
  } finally {
    await session.endSession();
  }
}

function isDuplicateKey(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11000;
}
