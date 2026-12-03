import mongoose from "mongoose";
import { UserModel, WalletLedgerModel } from "../../database/models/index.js";

export async function chargeVpsBalance(telegramId: string, amount: number, referenceId: string): Promise<boolean> {
  const session = await mongoose.startSession();
  try {
    let charged = false;
    await session.withTransaction(async () => {
      const user = await UserModel.findOneAndUpdate(
        { telegramId, balance: { $gte: amount } },
        { $inc: { balance: -amount } },
        { new: true, session },
      );
      if (!user) return;
      await WalletLedgerModel.create([{ telegramId, amount: -amount, kind: "VPS_INSTALL_CHARGE", referenceId }], { session });
      charged = true;
    });
    return charged;
  } finally {
    await session.endSession();
  }
}

export async function refundVpsBalance(telegramId: string, amount: number, referenceId: string): Promise<boolean> {
  const session = await mongoose.startSession();
  try {
    let refunded = false;
    await session.withTransaction(async () => {
      const exists = await WalletLedgerModel.exists({ referenceId, kind: "VPS_INSTALL_REFUND" }).session(session);
      if (exists) return;
      const user = await UserModel.findOne({ telegramId }).session(session);
      if (!user) return;
      await UserModel.updateOne({ _id: user._id }, { $inc: { balance: amount } }, { session });
      await WalletLedgerModel.create([{ telegramId, amount, kind: "VPS_INSTALL_REFUND", referenceId }], { session });
      refunded = true;
    });
    return refunded;
  } finally {
    await session.endSession();
  }
}
