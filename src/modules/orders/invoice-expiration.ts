import mongoose from "mongoose";
import { OrderModel, PaymentModel, ProductModel } from "../../database/models/index.js";
import { restoreInventory } from "./inventory-reservation.js";

export async function expirePendingInvoice(paymentId: string, orderId: string): Promise<boolean> {
  const session = await mongoose.startSession();
  try {
    let expired = false;
    await session.withTransaction(async () => {
      expired = false;
      const order = await OrderModel.findOneAndUpdate(
        { _id: orderId, status: "PENDING_PAYMENT" },
        { $set: { status: "EXPIRED", reservedStock: [] } },
        { new: false, session },
      ).select("+reservedStock items").lean();
      if (!order) return;
      const payment = await PaymentModel.findOneAndUpdate(
        { _id: paymentId, orderId, status: "PENDING", expiresAt: { $lte: new Date() } },
        { $set: { status: "EXPIRED" } },
        { new: true, session },
      );
      if (!payment) throw new Error("Expired order has no pending payment");
      let reservationIndex = 0;
      for (const item of order.items) {
        const reservedStock = order.reservedStock.slice(reservationIndex, reservationIndex + item.quantity);
        if (reservedStock.length !== item.quantity) throw new Error("Reserved stock quantity mismatch");
        reservationIndex += item.quantity;
        if (reservedStock.length === 0) continue;
        const product = await ProductModel.findById(item.productId).select("stock").session(session).lean();
        if (!product) throw new Error("Reserved product not found");
        await ProductModel.updateOne(
          { _id: item.productId },
          { $set: { stock: restoreInventory(product.stock, reservedStock) } },
          { session },
        );
      }
      if (reservationIndex !== order.reservedStock.length) throw new Error("Reserved stock quantity mismatch");
      expired = true;
    });
    return expired;
  } finally {
    await session.endSession();
  }
}

export async function expirePendingInvoices(): Promise<number> {
  const expired = await PaymentModel.find({ status: "PENDING", expiresAt: { $lte: new Date() } }).select("_id orderId").lean();
  let count = 0;
  for (const payment of expired) {
    if (await expirePendingInvoice(String(payment._id), String(payment.orderId))) count += 1;
  }
  return count;
}
