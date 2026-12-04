import mongoose from "mongoose";
import { FulfillmentModel, DigitalStockModel, OrderModel, ProductModel, UserModel, AuditLogModel } from "../../database/models/index.js";
import type { OrderStatus } from "../orders/order-state.js";
import { canTransitionOrder } from "../orders/order-state.js";
import { GptProvider } from "./gpt-provider.js";
import axios from "axios";

export interface ProductProvider {
  checkAvailability(productId: string, quantity: number): Promise<boolean>;
  fulfillOrder(input: { orderId: string; productId: string; quantity: number }): Promise<string[]>;
  getFulfillmentStatus(orderId: string): Promise<"PENDING" | "PROCESSING" | "FULFILLED" | "FAILED">;
  getResult(orderId: string): Promise<string[]>;
}

export class InternalStockProvider implements ProductProvider {
  async checkAvailability(productId: string, _quantity: number): Promise<boolean> {
    const product = await ProductModel.findById(productId).select("isActive").lean();
    return Boolean(product?.isActive);
  }

  async fulfillOrder(input: { orderId: string; productId: string; quantity: number }): Promise<string[]> {
    const order = await OrderModel.findById(input.orderId).select("+reservedStock").lean();
    if (!order) throw new Error("Order not found during fulfillment");
    if (order.reservedStock.length < input.quantity) throw new Error("Reserved stock missing");
    return order.reservedStock.slice(0, input.quantity);
  }

  async getFulfillmentStatus(orderId: string): Promise<"PENDING" | "PROCESSING" | "FULFILLED" | "FAILED"> {
    return (await FulfillmentModel.findOne({ orderId }).select("status").lean())?.status ?? "PENDING";
  }

  async getResult(orderId: string): Promise<string[]> {
    const result = await FulfillmentModel.findOne({ orderId }).select("+result").lean();
    return result?.result ? JSON.parse(result.result) as string[] : [];
  }
}

export class StoreProvider implements ProductProvider {
  private readonly stock = new InternalStockProvider();
  private readonly gpt: GptProvider;

  constructor(adminNotify: (message: string) => Promise<void>) {
    this.gpt = new GptProvider(adminNotify);
  }

  private async providerForProduct(productId: string): Promise<ProductProvider> {
    const product = await ProductModel.findById(productId).select("fulfillmentType provider deliveryType deliveryMessage fileId fileUrl webhookUrl apiHeader").lean();
    if (!product) throw new Error("Product not found during fulfillment");
    if (product.fulfillmentType === "CUSTOM" && product.provider === "gpt") return this.gpt;
    if (product.deliveryType === "FILE" || product.deliveryType === "MANUAL_PREORDER" || product.deliveryType === "DYNAMIC_API") {
      return {
        checkAvailability: async () => true,
        fulfillOrder: async (input) => {
          if (product.deliveryType === "DYNAMIC_API" && product.webhookUrl) {
            const response = await axios.post(product.webhookUrl, { orderId: input.orderId, productId: input.productId, quantity: input.quantity }, { headers: product.apiHeader ?? {}, timeout: 60_000 });
            return [typeof response.data === "string" ? response.data : JSON.stringify(response.data)];
          }
          const value = product.fileUrl || product.fileId || product.deliveryMessage;
          return [value || "Pesanan diterima dan sedang diproses."];
        },
        getFulfillmentStatus: async () => "FULFILLED",
        getResult: async () => [],
      };
    }
    return this.stock;
  }

  async checkAvailability(productId: string, quantity: number): Promise<boolean> {
    return (await this.providerForProduct(productId)).checkAvailability(productId, quantity);
  }

  async fulfillOrder(input: { orderId: string; productId: string; quantity: number }): Promise<string[]> {
    return (await this.providerForProduct(input.productId)).fulfillOrder(input);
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
        { $setOnInsert: { orderId: order._id, provider: "store", status: "PROCESSING", startedAt: new Date() }, $inc: { attempts: 1 } },
        { upsert: true, new: true, session },
      );
      claimed = true;
    });
    if (!claimed) return null;
    const order = await OrderModel.findById(orderId).select("+reservedStock").lean();
    if (!order) throw new Error("Order not found");
    const items: string[] = [];
    for (const item of order.items) {
      if (!(await provider.checkAvailability(String(item.productId), item.quantity))) throw new Error("Insufficient stock");
      items.push(...await provider.fulfillOrder({ orderId, productId: String(item.productId), quantity: item.quantity }));
    }
    await session.withTransaction(async () => {
      await FulfillmentModel.updateOne({ orderId, status: "PROCESSING" }, { $set: { status: "FULFILLED", result: JSON.stringify(items), completedAt: new Date() } }, { session });
      await OrderModel.updateOne({ _id: orderId, status: "PROCESSING" }, { $set: { status: "FULFILLED", completedAt: new Date() } }, { session });
      await DigitalStockModel.updateMany({ orderId, status: "RESERVED" }, { $set: { status: "SOLD", soldTo: String(order.userId), soldAt: new Date() } }, { session });\n      if (order.reservedStock.length) { await ProductModel.updateMany({ stock: { $in: order.reservedStock } }, { $pull: { stock: { $in: order.reservedStock } } }, { session }); }
      await AuditLogModel.create([{ actorId: "system", action: "ORDER_FULFILLED", resource: "order", resourceId: orderId, metadata: {} }], { session });
    });
    return items;
  } catch (error: unknown) {
    await DigitalStockModel.updateMany({ orderId, status: "RESERVED" }, { $set: { status: "AVAILABLE" }, $unset: { orderId: 1, reservedAt: 1 } });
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
