import mongoose from "mongoose";
import { FulfillmentModel, OrderModel, ProductModel, UserModel, AuditLogModel } from "../../database/models/index.js";
import type { OrderStatus } from "../orders/order-state.js";
import { canTransitionOrder } from "../orders/order-state.js";
import { GptProvider } from "./gpt-provider.js";

export interface ProductProvider {
  checkAvailability(productId: string, quantity: number): Promise<boolean>;
  fulfillOrder(input: { orderId: string; productId: string; quantity: number }): Promise<string[]>;
  getFulfillmentStatus(orderId: string): Promise<"PENDING" | "PROCESSING" | "FULFILLED" | "FAILED">;
  getResult(orderId: string): Promise<string[]>;
}

export class InternalStockProvider implements ProductProvider {
  async checkAvailability(productId: string, quantity: number): Promise<boolean> {
    const product = await ProductModel.findById(productId).select("stock isActive").lean();
    return Boolean(product?.isActive && product.stock.length >= quantity);
  }

  async fulfillOrder(input: { orderId: string; productId: string; quantity: number }): Promise<string[]> {
    const stock: string[] = [];
    for (let index = 0; index < input.quantity; index += 1) {
      const product = await ProductModel.findOneAndUpdate(
        { _id: input.productId, isActive: true, "stock.0": { $exists: true } },
        { $pop: { stock: -1 } },
        { new: false },
      ).select("stock").lean();
      const item = product?.stock[0];
      if (!item) throw new Error("Product stock depleted during fulfillment");
      stock.push(item);
    }
    return stock;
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
    const product = await ProductModel.findById(productId).select("fulfillmentType provider").lean();
    if (!product) throw new Error("Product not found during fulfillment");
    if (product.fulfillmentType === "CUSTOM" && product.provider === "gpt") return this.gpt;
    return this.stock;
  }

  async checkAvailability(productId: string, quantity: number): Promise<boolean> {
    return (await this.providerForProduct(productId)).checkAvailability(productId, quantity);
  }

  async fulfillOrder(input: { orderId: string; productId: string; quantity: number }): Promise<string[]> {
    return (await this.providerForProduct(input.productId)).fulfillOrder(input);
  }

  async getFulfillmentStatus(orderId: string): Promise<"PENDING" | "PROCESSING" | "FULFILLED" | "FAILED"> {
    return (await this.stock.getFulfillmentStatus(orderId));
  }

  async getResult(orderId: string): Promise<string[]> {
    return (await this.stock.getResult(orderId));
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
    const order = await OrderModel.findById(orderId).lean();
    if (!order) throw new Error("Order not found");
    const items: string[] = [];
    for (const item of order.items) {
      if (!(await provider.checkAvailability(String(item.productId), item.quantity))) throw new Error("Insufficient stock");
      items.push(...await provider.fulfillOrder({ orderId, productId: String(item.productId), quantity: item.quantity }));
    }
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
