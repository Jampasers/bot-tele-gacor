import mongoose, { Types } from "mongoose";
import crypto from "node:crypto";
import { CartModel, DigitalStockModel, OrderModel, ProductModel, WarrantyClaimModel, PromoCodeModel, RestockAlertModel, UserModel, type ProductRecord } from "../../database/models/index.js";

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
  const product = await ProductModel.findById(productId).select("stock fulfillmentType").lean();
  if (!product) return 0;
  if (product.fulfillmentType === "CUSTOM") return Number.MAX_SAFE_INTEGER;
  const digitalStockExists = await DigitalStockModel.exists({ productId });
  if (digitalStockExists) return DigitalStockModel.countDocuments({ productId, status: "AVAILABLE" });
  if (product.stock.length > 0) {
    await syncLegacyStock(productId);
    return DigitalStockModel.countDocuments({ productId, status: "AVAILABLE" });
  }
  return 0;
}

function encryptTotpSecret(secret: string): string {
  const key = crypto.createHash("sha256").update(process.env.BOT_TOKEN ?? "bot-tele-gacor-local-secret").digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(secret.trim().toUpperCase().replace(/[\\s-]+/g, "").replace(/=+$/g, ""), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}
export async function addStock(productId: string, values: string[]): Promise<number> {
  if (!values.length) return 0;
  const docs = values.map((raw) => {
    const parts = raw.split("|").map((v) => v.trim());
    const hasTotp = parts.length === 4 && /^[A-Z0-9_-]{3,40}$/i.test(parts[2] ?? "") && /^[A-Z2-7\s=-]{8,128}$/i.test(parts[3] ?? "");
    const value = hasTotp ? parts.slice(0, 2).join("|") : raw;
    return {
      productId,
      value,
      status: "AVAILABLE" as const,
      ...(hasTotp ? { accountCode: parts[2]!.toUpperCase(), totpSecretEncrypted: encryptTotpSecret(parts[3]!) } : {}),
    };
  });
  await DigitalStockModel.insertMany(docs, { ordered: true });
  await ProductModel.updateOne({ _id: productId }, { $push: { stock: { $each: docs.map((doc) => doc.value) } } });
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

function warrantyExpiresAt(createdAt: Date, duration: number, unit: string): Date {
  const date = new Date(createdAt);
  if (unit === "HOURS") date.setHours(date.getHours() + duration);
  else if (unit === "DAYS") date.setDate(date.getDate() + duration);
  else if (unit === "WEEKS") date.setDate(date.getDate() + duration * 7);
  else if (unit === "MONTHS") date.setMonth(date.getMonth() + duration);
  return date;
}

export async function createWarrantyClaim(input: {
  orderId: string;
  userId: string;
  productId: string;
  reason: string;
}): Promise<void> {
  const product = await ProductModel.findById(input.productId).select("warrantyDuration warrantyUnit maxClaims").lean();
  if (!product || product.warrantyDuration <= 0 || product.warrantyUnit === "NONE") throw new Error("WARRANTY_DISABLED");
  const order = await OrderModel.findOne({ _id: input.orderId, userId: input.userId, status: "FULFILLED" }).select("createdAt").lean();
  if (!order) throw new Error("ORDER_NOT_FOUND");
  if (warrantyExpiresAt(order.createdAt, product.warrantyDuration, product.warrantyUnit).getTime() <= Date.now()) throw new Error("WARRANTY_EXPIRED");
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
  if (action === "refund") {
    const order = await OrderModel.findById(claim.orderId).select("total").lean();
    const amount = order?.total ?? 0;
    if (amount > 0) await UserModel.updateOne({ _id: claim.userId }, { $inc: { balance: amount } });
  }
  await WarrantyClaimModel.updateOne({ _id: claimId }, { $set: { status: action === "refund" ? "REFUNDED" : "REJECTED", adminId, adminReason: reason || (action === "refund" ? "Refund garansi." : "Klaim ditolak."), resolvedAt: new Date() } });
}


export interface ProductWithStock {
  id: string;
  name: string;
  category: string;
  description: string;
  deliveryMessage: string;
  price: number;
  bulkDiscounts: { minQty: number; pricePerUnit: number }[];
  fulfillmentType: "STOCK" | "CUSTOM";
  deliveryType: "CREDENTIAL" | "FILE" | "DYNAMIC_API" | "MANUAL_PREORDER";
  provider: string;
  providerProductId?: string;
  isActive: boolean;
  warrantyDuration: number;
  warrantyUnit: "HOURS" | "DAYS" | "WEEKS" | "MONTHS" | "NONE";
  maxClaims: number;
  stockCount: number;
  soldCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface BulkPricingResult {
  unitPrice: number;
  totalPrice: number;
  normalPrice: number;
  normalTotalPrice: number;
  discountAmount: number;
  discountPercent: number;
  appliedTier?: { minQty: number; pricePerUnit: number };
  nextTier?: { tier: { minQty: number; pricePerUnit: number }; neededQty: number; pricePerUnit: number; discountPercent: number };
}

/** Bot-tele-style pricing: highest matching tier wins, but never raises the base price. */
export function calculatePricing(product: { price: number; bulkDiscounts?: { minQty: number; pricePerUnit: number }[] }, quantity: number): BulkPricingResult {
  const safeQty = Math.max(1, Math.floor(Number(quantity) || 1));
  const normalPrice = Math.max(0, product.price);
  const normalTotalPrice = normalPrice * safeQty;
  const tiers = [...(product.bulkDiscounts ?? [])]
    .filter((tier) => Number.isSafeInteger(tier.minQty) && tier.minQty >= 2 && Number.isFinite(tier.pricePerUnit) && tier.pricePerUnit >= 0)
    .sort((a, b) => a.minQty - b.minQty);
  const matching = tiers.filter((tier) => safeQty >= tier.minQty);
  const applied = matching.at(-1);
  const unitPrice = applied && applied.pricePerUnit < normalPrice ? applied.pricePerUnit : normalPrice;
  const totalPrice = unitPrice * safeQty;
  const discountAmount = Math.max(0, normalTotalPrice - totalPrice);
  const discountPercent = normalPrice > 0 ? Math.round(((normalPrice - unitPrice) / normalPrice) * 100) : 0;
  const next = tiers.find((tier) => tier.minQty > safeQty && tier.pricePerUnit < unitPrice);
  return {
    unitPrice, totalPrice, normalPrice, normalTotalPrice, discountAmount, discountPercent,
    appliedTier: applied && applied.pricePerUnit < normalPrice ? applied : undefined,
    nextTier: next ? { tier: next, neededQty: next.minQty - safeQty, pricePerUnit: next.pricePerUnit, discountPercent: normalPrice > 0 ? Math.round(((normalPrice - next.pricePerUnit) / normalPrice) * 100) : 0 } : undefined,
  };
}

export async function addOrUpdateBulkDiscount(productId: string, minQty: number, pricePerUnit: number): Promise<void> {
  if (!Number.isSafeInteger(minQty) || minQty < 2 || !Number.isSafeInteger(pricePerUnit) || pricePerUnit < 0) throw new Error("INVALID_BULK_DISCOUNT");
  const product = await ProductModel.findById(productId);
  if (!product) throw new Error("PRODUCT_NOT_FOUND");
  product.bulkDiscounts = [...(product.bulkDiscounts ?? []).filter((tier) => tier.minQty !== minQty), { minQty, pricePerUnit }].sort((a, b) => a.minQty - b.minQty);
  await product.save();
}

export async function createProduct(data: Partial<Pick<ProductRecord, "name" | "category" | "description" | "price" | "fulfillmentType" | "deliveryType" | "deliveryMessage" | "fileId" | "fileUrl" | "webhookUrl" | "apiHeader" | "warrantyDuration" | "warrantyUnit" | "maxClaims" | "provider" | "providerProductId">> & { bulkDiscounts?: { minQty: number; pricePerUnit: number }[] }): Promise<ProductRecord> {
  const price = data.price;
  if (!data.name?.trim() || price === undefined || !Number.isSafeInteger(price) || price < 1) throw new Error("INVALID_PRODUCT");
  return ProductModel.create({
    name: data.name.trim(), category: data.category?.trim() || "Umum", description: data.description?.trim() || "", price,
    fulfillmentType: data.fulfillmentType ?? "STOCK", deliveryType: data.deliveryType ?? "CREDENTIAL", deliveryMessage: data.deliveryMessage?.trim() || "",
    fileId: data.fileId?.trim() || undefined, fileUrl: data.fileUrl?.trim() || undefined, webhookUrl: data.webhookUrl?.trim() || undefined,
    apiHeader: data.apiHeader ?? {}, warrantyDuration: Math.max(0, data.warrantyDuration ?? 0), warrantyUnit: data.warrantyUnit ?? "NONE",
    maxClaims: Math.max(0, data.maxClaims ?? 1), provider: data.provider ?? "internal-stock", providerProductId: data.providerProductId,
    bulkDiscounts: [...(data.bulkDiscounts ?? [])].sort((a, b) => a.minQty - b.minQty), stock: [], isActive: true,
  });
}

export async function updateProduct(productId: string, data: Partial<ProductRecord>): Promise<ProductRecord | null> {
  return ProductModel.findByIdAndUpdate(productId, { $set: data }, { new: true, runValidators: true }).lean();
}

export async function deleteProduct(productId: string): Promise<{ deleted: boolean; stockDeleted: number }> {
  const product = await ProductModel.findByIdAndDelete(productId).lean();
  if (!product) return { deleted: false, stockDeleted: 0 };
  const stock = await DigitalStockModel.deleteMany({ productId });
  await CartModel.updateMany({}, { $pull: { items: { productId: new Types.ObjectId(productId) } } });
  await WarrantyClaimModel.deleteMany({ productId });
  return { deleted: true, stockDeleted: stock.deletedCount ?? 0 };
}

export async function getAllCategories(): Promise<string[]> {
  const values = await ProductModel.distinct("category");
  return values.filter((value): value is string => typeof value === "string" && value.trim().length > 0).sort();
}

export async function getActiveCategories(): Promise<string[]> {
  const values = await ProductModel.distinct("category", { isActive: true });
  return values.filter((value): value is string => typeof value === "string" && value.trim().length > 0).sort();
}

export async function getProductWithStock(productId: string): Promise<ProductWithStock | null> {
  if (!Types.ObjectId.isValid(productId)) return null;
  const product = await ProductModel.findById(productId).lean();
  if (!product) return null;
  if (product.fulfillmentType !== "CUSTOM") await syncLegacyStock(productId);
  const stockCount = product.fulfillmentType === "CUSTOM" ? Number.MAX_SAFE_INTEGER : await DigitalStockModel.countDocuments({ productId, status: "AVAILABLE" });
  const soldCount = await DigitalStockModel.countDocuments({ productId, status: "SOLD" });
  return { id: String(product._id), name: product.name, category: product.category, description: product.description, deliveryMessage: product.deliveryMessage, price: product.price, bulkDiscounts: product.bulkDiscounts ?? [], fulfillmentType: product.fulfillmentType, deliveryType: product.deliveryType, provider: product.provider, providerProductId: product.providerProductId, isActive: product.isActive, warrantyDuration: product.warrantyDuration, warrantyUnit: product.warrantyUnit, maxClaims: product.maxClaims, stockCount, soldCount, createdAt: product.createdAt, updatedAt: product.updatedAt };
}

export async function getAllProducts(options: { onlyActive?: boolean; category?: string } = {}): Promise<ProductWithStock[]> {
  const query: Record<string, unknown> = {};
  if (options.onlyActive) query.isActive = true;
  if (options.category) query.category = options.category;
  const products = await ProductModel.find(query).sort({ category: 1, name: 1 }).lean();
  return Promise.all(products.map((product) => getProductWithStock(String(product._id)))).then((items) => items.filter((item): item is ProductWithStock => Boolean(item)));
}

export async function getUnsoldStock(productId: string, limit = 50) {
  if (!Types.ObjectId.isValid(productId)) return [];
  await syncLegacyStock(productId);
  return DigitalStockModel.find({ productId, status: "AVAILABLE" }).sort({ createdAt: 1, _id: 1 }).limit(Math.min(500, Math.max(1, limit))).lean();
}

export async function getUnsoldStockCount(productId: string): Promise<number> {
  if (!Types.ObjectId.isValid(productId)) return 0;
  await syncLegacyStock(productId);
  return DigitalStockModel.countDocuments({ productId, status: "AVAILABLE" });
}

export async function getUnsoldStockPaginated(productId: string, page = 0, limit = 5) {
  if (!Types.ObjectId.isValid(productId)) return { items: [], total: 0, page: 0, totalPages: 0 };
  await syncLegacyStock(productId);
  const safeLimit = Math.min(50, Math.max(1, Math.floor(limit)));
  const total = await DigitalStockModel.countDocuments({ productId, status: "AVAILABLE" });
  const totalPages = Math.ceil(total / safeLimit);
  const safePage = Math.max(0, Math.min(Math.floor(page), Math.max(0, totalPages - 1)));
  const items = await DigitalStockModel.find({ productId, status: "AVAILABLE" }).sort({ createdAt: 1, _id: 1 }).skip(safePage * safeLimit).limit(safeLimit).lean();
  return { items, total, page: safePage, totalPages };
}

export async function getSingleStockItem(stockId: string) {
  if (!Types.ObjectId.isValid(stockId)) return null;
  return DigitalStockModel.findById(stockId).lean();
}

export async function takeStockItem(stockId: string) {
  if (!Types.ObjectId.isValid(stockId)) return null;
  const item = await DigitalStockModel.findOneAndUpdate({ _id: stockId, status: "AVAILABLE" }, { $set: { status: "SOLD", soldAt: new Date() } }, { new: true }).lean();
  if (item) await ProductModel.updateOne({ _id: item.productId }, { $pull: { stock: item.value } });
  return item;
}

export async function deleteStockItem(stockId: string): Promise<boolean> {
  if (!Types.ObjectId.isValid(stockId)) return false;
  const item = await DigitalStockModel.findOneAndDelete({ _id: stockId, status: "AVAILABLE" }).lean();
  if (!item) return false;
  await ProductModel.updateOne({ _id: item.productId }, { $pull: { stock: item.value } });
  return true;
}

export async function takeStockBulk(productId: string, quantity: number) {
  return takeStock(productId, Math.min(500, Math.max(1, Math.floor(quantity))));
}

export async function getPlatformStats() {
  const [totalProducts, activeProducts, totalStockAvailable, totalStockSold, revenueAgg, categories] = await Promise.all([
    ProductModel.countDocuments(), ProductModel.countDocuments({ isActive: true }), DigitalStockModel.countDocuments({ status: "AVAILABLE" }), DigitalStockModel.countDocuments({ status: "SOLD" }), OrderModel.aggregate([{ $match: { status: "FULFILLED" } }, { $group: { _id: null, total: { $sum: "$total" } } }]), ProductModel.distinct("category"),
  ]);
  return { totalProducts, activeProducts, totalCategories: categories.length, totalStockAvailable, totalStockSold, totalRevenue: revenueAgg[0]?.total ?? 0 };
}


export interface CartSummaryItem {
  productId: string;
  productName: string;
  category: string;
  quantity: number;
  unitPrice: number;
  lineTotalPrice: number;
  discountAmount: number;
  fulfillmentType: "STOCK" | "CUSTOM";
  deliveryType: "CREDENTIAL" | "FILE" | "DYNAMIC_API" | "MANUAL_PREORDER";
  availableStock: number;
  isAvailable: boolean;
  unavailableReason?: string;
}

export interface CartSummary {
  items: CartSummaryItem[];
  totalQuantity: number;
  totalUniqueItems: number;
  totalRawPrice: number;
  totalDiscount: number;
  totalPrice: number;
  isCartValid: boolean;
}

export async function getCartSummary(userId: string): Promise<CartSummary> {
  const cart = await CartModel.findOne({ userId }).lean();
  if (!cart?.items.length) {
    return { items: [], totalQuantity: 0, totalUniqueItems: 0, totalRawPrice: 0, totalDiscount: 0, totalPrice: 0, isCartValid: true };
  }
  const ids = cart.items.map((item) => item.productId);
  const products = await ProductModel.find({ _id: { $in: ids } }).lean();
  const byId = new Map(products.map((p) => [String(p._id), p]));
  const items: CartSummaryItem[] = [];
  for (const item of cart.items) {
    const product = byId.get(String(item.productId));
    if (!product || !product.isActive) {
      items.push({
        productId: String(item.productId), productName: product?.name ?? "Produk tidak tersedia",
        category: product?.category ?? "Umum", quantity: item.quantity, unitPrice: 0, lineTotalPrice: 0,
        discountAmount: 0, fulfillmentType: product?.fulfillmentType ?? "STOCK",
        deliveryType: product?.deliveryType ?? "CREDENTIAL", availableStock: 0,
        isAvailable: false, unavailableReason: "Produk tidak tersedia atau dinonaktifkan",
      });
      continue;
    }
    const availableStock = product.fulfillmentType === "CUSTOM" ? Number.MAX_SAFE_INTEGER : await getAvailableStock(String(product._id));
    const pricing = calculatePricing(product, item.quantity);
    const isAvailable = product.fulfillmentType === "CUSTOM" || availableStock >= item.quantity;
    items.push({
      productId: String(product._id), productName: product.name, category: product.category,
      quantity: item.quantity, unitPrice: pricing.unitPrice, lineTotalPrice: pricing.totalPrice,
      discountAmount: pricing.discountAmount, fulfillmentType: product.fulfillmentType,
      deliveryType: product.deliveryType, availableStock, isAvailable,
      unavailableReason: isAvailable ? undefined : `Stok tidak cukup (tersedia ${availableStock})`,
    });
  }
  const validItems = items.filter((item) => item.isAvailable);
  const totalQuantity = validItems.reduce((sum, item) => sum + item.quantity, 0);
  const totalRawPrice = validItems.reduce((sum, item) => sum + item.quantity * (products.find((p) => String(p._id) === item.productId)?.price ?? item.unitPrice), 0);
  const totalPrice = validItems.reduce((sum, item) => sum + item.lineTotalPrice, 0);
  return {
    items, totalQuantity, totalUniqueItems: validItems.length, totalRawPrice,
    totalDiscount: Math.max(0, totalRawPrice - totalPrice), totalPrice,
    isCartValid: items.length > 0 && items.every((item) => item.isAvailable),
  };
}

export async function getUserProductOrders(userId: string, limit = 10) {
  return OrderModel.find({ userId }).sort({ createdAt: -1 }).limit(Math.max(1, Math.min(50, limit))).lean();
}

export interface PromoValidationResult {
  valid: boolean;
  discountAmount: number;
  discountedPrice: number;
  message: string;
}
export async function validatePromo(code: string, userId: string, purchaseAmount: number): Promise<PromoValidationResult> {
  const normalized = code.trim().toUpperCase();
  const promo = await PromoCodeModel.findOne({ code: normalized });
  if (!promo) return { valid:false, discountAmount:0, discountedPrice:purchaseAmount, message:"❌ Kode promo tidak ditemukan." };
  if (!promo.isActive) return { valid:false, discountAmount:0, discountedPrice:purchaseAmount, message:"❌ Kode promo sudah tidak aktif." };
  if (new Date() > promo.expiresAt) return { valid:false, discountAmount:0, discountedPrice:purchaseAmount, message:"❌ Kode promo sudah kedaluwarsa." };
  if (promo.usedCount >= promo.quota) return { valid:false, discountAmount:0, discountedPrice:purchaseAmount, message:"❌ Kuota promo sudah habis." };
  if (promo.usedBy.includes(userId)) return { valid:false, discountAmount:0, discountedPrice:purchaseAmount, message:"❌ Kamu sudah pernah menggunakan promo ini." };
  if (purchaseAmount < promo.minSpend) return { valid:false, discountAmount:0, discountedPrice:purchaseAmount, message:`❌ Minimal pembelian Rp${promo.minSpend.toLocaleString("id-ID")}.` };
  let discount = promo.discountType === "FIXED" ? promo.discountValue : Math.round(purchaseAmount * promo.discountValue / 100);
  if (promo.maxDiscount !== undefined && promo.maxDiscount !== null) discount = Math.min(discount, promo.maxDiscount);
  discount = Math.min(discount, purchaseAmount);
  return { valid:true, discountAmount:discount, discountedPrice:purchaseAmount-discount, message:`✅ Promo ${normalized} diterapkan: -Rp${discount.toLocaleString("id-ID")}` };
}
export async function applyPromo(code: string, userId: string): Promise<void> {
  await PromoCodeModel.findOneAndUpdate({code:code.trim().toUpperCase()}, {$inc:{usedCount:1},$addToSet:{usedBy:userId}});
}
export async function subscribeRestock(productId: string, userId: string, chatId: string): Promise<boolean> {
  try { await RestockAlertModel.create({productId,userId,chatId}); return true; } catch { return false; }
}
export async function getRestockSubscribers(productId: string) {
  return RestockAlertModel.find({productId}).lean();
}
export async function clearRestockSubscribers(productId: string): Promise<void> {
  await RestockAlertModel.deleteMany({productId});
}
