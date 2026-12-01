import mongoose from "mongoose";
import { FulfillmentModel, OrderModel, UserModel, AuditLogModel } from "../../database/models/index.js";
import type { OrderStatus } from "../orders/order-state.js";
import { canTransitionOrder } from "../orders/order-state.js";

export interface ProductProvider {
  fulfillOrder(input: { orderId: string; productId: string; quantity: number; reservedStock: string[] }): Promise<string[]>;
  getFulfillmentStatus(orderId: string): Promise<"PENDING" | "PROCESSING" | "FULFILLED" | "FAILED">;
  getResult(orderId: string): Promise<string[]>;
}

export class InternalStockProvider implements ProductProvider {
  async fulfillOrder(input: { orderId: string; productId: string; quantity: number; reservedStock: string[] }): Promise<string[]> {
    if (input.reservedStock.length !== input.quantity) throw new Error("Reserved stock quantity mismatch");
    return [...input.reservedStock];
  }

  async getFulfillmentStatus(orderId: string): Promise<"PENDING" | "PROCESSING" | "FULFILLED" | "FAILED"> {
    return (await FulfillmentModel.findOne({ orderId }).select("status").lean())?.status ?? "PENDING";
  }

  async getResult(orderId: string): Promise<string[]> {
    const result = await FulfillmentModel.findOne({ orderId }).select("+result").lean();
    return result?.result ? JSON.parse(result.result) as string[] : [];
  }
}

export async function fulfillPaidOrder(orderId: string, provider: ProductProvider): Promise<string[] | null> {
  const session = await mongoose.startSession();
  try {
    let claimed = false;
    await session.withTransaction(async () => {
      const order = await OrderModel.findOneAndUpdate({ _id: orderId, status: "PAID" }, { $set: { status: "PROCESSING" } }, { new: true, session });
      if (!order) return;
      if (!canTransitionOrder("PAID", "PROCESSING")) throw new Error("Illegal order transition");
      await FulfillmentModel.findOneAndUpdate(
        { orderId: order._id },
        { $set: { status: "PROCESSING", startedAt: new Date() }, $setOnInsert: { orderId: order._id, provider: "internal-stock" }, $unset: { error: 1 }, $inc: { attempts: 1 } },
        { upsert: true, new: true, session },
      );
      claimed = true;
    });
    if (!claimed) return null;
    const order = await OrderModel.findById(orderId).select("items +reservedStock").lean();
    if (!order) throw new Error("Order not found");
    const items: string[] = [];
    let reservationIndex = 0;
    for (const item of order.items) {
      const reservedStock = order.reservedStock.slice(reservationIndex, reservationIndex + item.quantity);
      if (reservedStock.length !== item.quantity) throw new Error("Reserved stock quantity mismatch");
      reservationIndex += item.quantity;
      items.push(...await provider.fulfillOrder({ orderId, productId: String(item.productId), quantity: item.quantity, reservedStock }));
    }
    if (reservationIndex !== order.reservedStock.length) throw new Error("Reserved stock quantity mismatch");
    await session.withTransaction(async () => {
      await FulfillmentModel.updateOne({ orderId, status: "PROCESSING" }, { $set: { status: "FULFILLED", result: JSON.stringify(items), completedAt: new Date() } }, { session });
      await OrderModel.updateOne({ _id: orderId, status: "PROCESSING" }, { $set: { status: "FULFILLED", completedAt: new Date() } }, { session });
      await AuditLogModel.create([{ actorId: "system", action: "ORDER_FULFILLED", resource: "order", resourceId: orderId, metadata: {} }], { session });
    });
    return items;
  } catch (error: unknown) {
    await Promise.all([
      FulfillmentModel.updateOne({ orderId, status: "PROCESSING" }, { $set: { status: "FAILED", error: error instanceof Error ? error.message : "Fulfillment failed" } }),
      OrderModel.updateOne({ _id: orderId, status: "PROCESSING" }, { $set: { status: "FAILED" as OrderStatus } }),
    ]);
    throw error;
  } finally {
    await session.endSession();
  }
}

export async function creditWallet(telegramId: string, amount: number, paymentId: string): Promise<void> {
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("Invalid wallet credit");
  await UserModel.updateOne({ telegramId }, { $inc: { balance: amount } });
  await AuditLogModel.create({ actorId: "system", action: "WALLET_CREDITED", resource: "payment", resourceId: paymentId, metadata: { amount } });
}
