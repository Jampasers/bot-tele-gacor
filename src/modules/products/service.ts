import mongoose, { Types } from "mongoose";
import { CartModel, DigitalStockModel, ProductModel, WarrantyClaimModel } from "../../database/models/index.js";

export function getUnitPrice(product: { price: number; bulkDiscounts?: { minQty: number; pricePerUnit: number }[] }, quantity: number): number {
  return [...(product.bulkDiscounts ?? [])]
    .filter((tier) => quantity >= tier.minQty)
    .sort((a, b) => b.minQty - a.minQty)[0]?.pricePerUnit ?? product.price;
}

export async function syncLegacyStock(productId: string): Promise<number> {
  const existing = await DigitalStockModel.countDocuments({ productId });
  if (existing > 0) return existing;
  const product = await ProductModel.findById(productId).select("stock fulfillmentType").lean();
  if (!product || product.fulfillmentType === "CUSTOM" || !product.stock.length) return 0;
  const docs = product.stock.map((value) => ({ productId, value, status: "AVAILABLE" as const }));
  await DigitalStockModel.insertMany(docs, { ordered: true });
  return docs.length;
}

export async function getAvailableStock(productId: string): Promise<number> {
  const count = await DigitalStockModel.countDocuments({ productId, status: "AVAILABLE" });
  if (count > 0) return count;
  const product = await ProductModel.findById(productId).select("stock fulfillmentType").lean();
  return product?.fulfillmentType === "CUSTOM" ? Number.MAX_SAFE_INTEGER : product?.stock.length ?? 0;
}

export async function addStock(productId: string, values: string[]): Promise<number> {
  if (!values.length) return 0;
  await DigitalStockModel.insertMany(values.map((value) => ({ productId, value, status: "AVAILABLE" })), { ordered: true });
  await ProductModel.updateOne({ _id: productId }, { $push: { stock: { $each: values } } });
  return values.length;
}

export async function takeStock(productId: string, quantity: number, orderId?: string): Promise<{ ids: Types.ObjectId[]; values: string[] }> {
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new Error("Invalid quantity");
  await syncLegacyStock(productId);
  const session = await mongoose.startSession();
  try {
    let result: { ids: Types.ObjectId[]; values: string[] } = { ids: [], values: [] };
    await session.withTransaction(async () => {
      const rows = await DigitalStockModel.find({ productId, status: "AVAILABLE" }).sort({ createdAt: 1, _id: 1 }).limit(quantity).session(session);
      if (rows.length < quantity) throw new Error("INSUFFICIENT_STOCK");
      const ids = rows.map((row) => row._id);
      await DigitalStockModel.updateMany(
        { _id: { $in: ids }, status: "AVAILABLE" },
        { $set: { status: orderId ? "RESERVED" : "SOLD", orderId: orderId ? new Types.ObjectId(orderId) : undefined, reservedAt: orderId ? new Date() : undefined, soldAt: orderId ? undefined : new Date() } },
        { session },
      );
      result = { ids, values: rows.map((row) => row.value) };
      if (!orderId) {
        await ProductModel.updateOne({ _id: productId }, { $pull: { stock: { $in: result.values } } }, { session });
      }
    });
    return result;
  } finally {
    await session.endSession();
  }
}

export async function releaseStock(stockIds: Types.ObjectId[], orderId?: string): Promise<void> {
  if (!stockIds.length) return;
  const rows = await DigitalStockModel.find({ _id: { $in: stockIds }, status: "RESERVED", ...(orderId ? { orderId } : {}) }).lean();
  if (!rows.length) return;
  await DigitalStockModel.updateMany({ _id: { $in: rows.map((row) => row._id) } }, { $set: { status: "AVAILABLE", orderId: undefined, reservedAt: undefined } });
}

export async function completeReservedStock(orderId: string): Promise<void> {
  await DigitalStockModel.updateMany({ orderId, status: "RESERVED" }, { $set: { status: "SOLD", soldAt: new Date() } });
}

export async function clearStock(productId: string): Promise<number> {
  const result = await DigitalStockModel.updateMany({ productId, status: "AVAILABLE" }, { $set: { status: "REMOVED", removedAt: new Date() } });
  await ProductModel.updateOne({ _id: productId }, { $set: { stock: [] } });
  return result.modifiedCount;
}

export async function removeStock(productId: string, quantity: number): Promise<string[]> {
  const taken = await takeStock(productId, quantity);
  return taken.values;
}

export async function getCart(userId: string) {
  return CartModel.findOne({ userId }).lean();
}

export async function setCartItem(userId: string, productId: string, quantity: number): Promise<void> {
  if (!Number.isSafeInteger(quantity) || quantity < 0) throw new Error("INVALID_QUANTITY");
  const cart = await CartModel.findOne({ userId });
  if (!cart) {
    if (quantity > 0) await CartModel.create({ userId, items: [{ productId, quantity }] });
    return;
  }
  const existing = cart.items.find((item) => String(item.productId) === productId);
  if (existing) existing.quantity = quantity;
  else if (quantity > 0) cart.items.push({ productId: new Types.ObjectId(productId), quantity });
  for (let i = cart.items.length - 1; i >= 0; i -= 1) {
    if (cart.items[i]?.quantity <= 0) cart.items.splice(i, 1);
  }
  await cart.save();
}

export async function clearCart(userId: string): Promise<void> {
  await CartModel.deleteOne({ userId });
}

export async function addBulkDiscount(productId: string, minQty: number, pricePerUnit: number): Promise<void> {
  if (!Number.isSafeInteger(minQty) || minQty < 2 || !Number.isSafeInteger(pricePerUnit) || pricePerUnit < 0) throw new Error("INVALID_BULK_DISCOUNT");
  await ProductModel.updateOne({ _id: productId }, { $push: { bulkDiscounts: { minQty, pricePerUnit } } });
}

export async function deleteBulkDiscount(productId: string, minQty: number): Promise<void> {
  await ProductModel.updateOne({ _id: productId }, { $pull: { bulkDiscounts: { minQty } } });
}

export async function clearBulkDiscounts(productId: string): Promise<void> {
  await ProductModel.updateOne({ _id: productId }, { $set: { bulkDiscounts: [] } });
}

export async function createWarrantyClaim(input: {
  orderId: string;
  userId: string;
  productId: string;
  reason: string;
}): Promise<void> {
  const product = await ProductModel.findById(input.productId).select("warrantyDuration warrantyUnit maxClaims").lean();
  if (!product || product.warrantyDuration <= 0 || product.warrantyUnit === "NONE") throw new Error("WARRANTY_DISABLED");
  const existing = await WarrantyClaimModel.countDocuments({ orderId: input.orderId, productId: input.productId, status: { $in: ["PENDING", "REPLACED", "REFUNDED"] } });
  if (existing >= product.maxClaims) throw new Error("CLAIM_LIMIT");
  await WarrantyClaimModel.create(input);
}

export async function resolveWarrantyClaim(claimId: string, action: "replace" | "refund" | "reject", adminId: string, reason?: string): Promise<void> {
  const claim = await WarrantyClaimModel.findById(claimId);
  if (!claim || claim.status !== "PENDING") throw new Error("CLAIM_NOT_FOUND");
  if (action === "replace") {
    const replacement = await takeStock(String(claim.productId), 1);
    await WarrantyClaimModel.updateOne({ _id: claimId }, { $set: { status: "REPLACED", adminId, adminReason: reason || "Stock diganti.", replacementStockId: replacement.ids[0], resolvedAt: new Date() } });
    return;
  }
  await WarrantyClaimModel.updateOne({ _id: claimId }, { $set: { status: action === "refund" ? "REFUNDED" : "REJECTED", adminId, adminReason: reason || (action === "refund" ? "Refund garansi." : "Klaim ditolak."), resolvedAt: new Date() } });
}
