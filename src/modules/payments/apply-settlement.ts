import mongoose from "mongoose";
import {
  PaymentModel,
  OrderModel,
  UserModel,
  WalletLedgerModel,
  AuditLogModel,
  PromoCodeModel,
  VpsInstallOrderModel,
} from "../../database/models/index.js";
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

export async function applyTopupSettlement(input: {
  paymentId: string;
  telegramId: string;
  transactionId: string;
  settlement: Settlement;
}): Promise<{ applied: boolean; creditedAmount: number; newBalance: number }> {
  const session = await mongoose.startSession();
  try {
    let applied = false;
    let creditedAmount = 0;
    let newBalance = 0;
    await session.withTransaction(async () => {
      const payment = await PaymentModel.findOneAndUpdate(
        { _id: input.paymentId, kind: "TOPUP", status: "PENDING", amount: input.settlement.amount, merchantId: input.settlement.merchantId },
        { $set: { status: "PAID", paidAt: new Date(input.settlement.paidAt), providerTransactionId: input.transactionId } },
        { new: true, session },
      );
      if (!payment) return;
      creditedAmount = payment.amount;
      const updatedUser = await UserModel.findOneAndUpdate(
        { telegramId: input.telegramId },
        { $inc: { balance: creditedAmount } },
        { new: true, session },
      );
      if (!updatedUser) throw new Error("Topup user not found");
      newBalance = updatedUser.balance;
      await WalletLedgerModel.create(
        [{ telegramId: input.telegramId, paymentId: payment._id, amount: creditedAmount, kind: "TOPUP_CREDIT", referenceId: payment.providerReference }],
        { session },
      );
      await AuditLogModel.create(
        [{ actorId: "gobiz", action: "TOPUP_SETTLED", resource: "topup", resourceId: String(payment._id), metadata: { telegramId: input.telegramId, transactionId: input.transactionId, amount: creditedAmount } }],
        { session },
      );
      applied = true;
    });
    return { applied, creditedAmount, newBalance };
  } catch (error: unknown) {
    if (isDuplicateKey(error)) return { applied: false, creditedAmount: 0, newBalance: 0 };
    logger.error({ err: error, paymentId: input.paymentId }, "Topup settlement transaction failed");
    throw error;
  } finally {
    await session.endSession();
  }
}

export async function applyVpsQrisSettlement(input: {
  paymentId: string;
  vpsOrderId: string;
  telegramId: string;
  transactionId: string;
  settlement: Settlement;
}): Promise<boolean> {
  const session = await mongoose.startSession();
  try {
    let applied = false;
    await session.withTransaction(async () => {
      const payment = await PaymentModel.findOneAndUpdate(
        { _id: input.paymentId, kind: "VPS", status: "PENDING", amount: input.settlement.amount, merchantId: input.settlement.merchantId },
        { $set: { status: "PAID", paidAt: new Date(input.settlement.paidAt), providerTransactionId: input.transactionId } },
        { new: true, session },
      );
      if (!payment) return;
      const vpsOrder = await VpsInstallOrderModel.findOneAndUpdate(
        { _id: input.vpsOrderId, status: "PENDING_PAYMENT" },
        { $set: { status: "PAID", currentStep: "queued", progress: 1, paidAt: new Date(input.settlement.paidAt) } },
        { new: true, session },
      );
      if (!vpsOrder) throw new Error("Paid VPS payment has no pending VPS order");
      const bonus = payment.uniqueCode;
      if (bonus > 0) {
        await UserModel.updateOne({ telegramId: input.telegramId }, { $inc: { balance: bonus } }, { session });
        await WalletLedgerModel.create(
          [{ telegramId: input.telegramId, paymentId: payment._id, amount: bonus, kind: "UNIQUE_CODE_CREDIT" }],
          { session },
        );
      }
      await AuditLogModel.create(
        [{ actorId: "gobiz", action: "VPS_PAYMENT_SETTLED", resource: "vps_order", resourceId: String(vpsOrder._id), metadata: { transactionId: input.transactionId, amount: payment.amount } }],
        { session },
      );
      applied = true;
    });
    return applied;
  } catch (error: unknown) {
    if (isDuplicateKey(error)) return false;
    logger.error({ err: error, paymentId: input.paymentId, vpsOrderId: input.vpsOrderId }, "VPS QRIS settlement transaction failed");
    throw error;
  } finally {
    await session.endSession();
  }
}

function isDuplicateKey(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11000;
}
