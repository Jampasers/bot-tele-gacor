import mongoose, { Schema, type Types } from "mongoose";
import { orderStatuses } from "../../modules/orders/order-state.js";

const userSchema = new Schema({
  telegramId: { type: String, required: true, unique: true, index: true },
  username: String,
  firstName: { type: String, required: true },
  lastName: String,
  balance: { type: Number, default: 0, min: 0 },
  cloudTosVersion: Number,
  cloudTosAcceptedAt: Date,
}, { timestamps: true });

const productSchema = new Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  category: { type: String, default: "Umum", trim: true, index: true },
  description: { type: String, default: "" },
  price: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  bulkDiscounts: {
    type: [{
      minQty: { type: Number, required: true, min: 2 },
      pricePerUnit: { type: Number, required: true, min: 0 },
    }],
    default: [],
  },
  fulfillmentType: { type: String, enum: ["STOCK", "CUSTOM"], default: "STOCK", index: true },
  deliveryType: { type: String, enum: ["CREDENTIAL", "FILE", "DYNAMIC_API", "MANUAL_PREORDER"], default: "CREDENTIAL", index: true },
  deliveryMessage: { type: String, default: "" },
  fileId: { type: String, trim: true },
  fileUrl: { type: String, trim: true },
  webhookUrl: { type: String, trim: true },
  apiHeader: { type: Schema.Types.Mixed, default: {} },
  warrantyDuration: { type: Number, default: 0, min: 0 },
  warrantyUnit: { type: String, enum: ["HOURS", "DAYS", "WEEKS", "MONTHS", "NONE"], default: "NONE" },
  maxClaims: { type: Number, default: 1, min: 0 },
  isActive: { type: Boolean, default: true, index: true },
  provider: { type: String, default: "internal-stock" },
  providerProductId: String,
  stock: { type: [String], default: [] },
}, { timestamps: true });

productSchema.index({ category: 1, isActive: 1 });


const digitalStockSchema = new Schema({
  productId: { type: Schema.Types.ObjectId, ref: "Product", required: true, index: true },
  value: { type: String, required: true },
  accountCode: { type: String, trim: true, uppercase: true, match: /^[A-Z0-9_-]{3,40}$/ },
  totpSecretEncrypted: { type: String, select: false },
  status: { type: String, enum: ["AVAILABLE", "RESERVED", "SOLD", "REMOVED"], default: "AVAILABLE", index: true },
  orderId: { type: Schema.Types.ObjectId, ref: "Order", index: true },
  reservedAt: Date,
  soldAt: Date,
  removedAt: Date,
  createdAt: { type: Date, default: Date.now, index: true },
}, { timestamps: true });
digitalStockSchema.index({ productId: 1, status: 1, createdAt: 1 });

const cartItemSchema = new Schema({
  productId: { type: Schema.Types.ObjectId, ref: "Product", required: true },
  quantity: { type: Number, required: true, min: 1 },
}, { _id: false });
const cartSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true, unique: true, index: true },
  items: { type: [cartItemSchema], default: [] },
}, { timestamps: true });

const warrantyClaimSchema = new Schema({
  orderId: { type: Schema.Types.ObjectId, ref: "Order", required: true, index: true },
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  productId: { type: Schema.Types.ObjectId, ref: "Product", required: true, index: true },
  reason: { type: String, required: true, maxlength: 2000 },
  status: { type: String, enum: ["PENDING", "REPLACED", "REFUNDED", "REJECTED"], default: "PENDING", index: true },
  adminId: String,
  adminReason: String,
  replacementStockId: { type: Schema.Types.ObjectId, ref: "DigitalStock" },
  resolvedAt: Date,
}, { timestamps: true });

const orderItemSchema = new Schema({
  productId: { type: Schema.Types.ObjectId, ref: "Product", required: true },
  name: { type: String, required: true },
  unitPrice: { type: Number, required: true, min: 1 },
  quantity: { type: Number, required: true, min: 1 },
}, { _id: false });

const orderSchema = new Schema({
  orderNumber: { type: String, required: true, unique: true, index: true },
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  items: { type: [orderItemSchema], required: true },
  reservedStock: { type: [String], default: [], select: false },
  subtotal: { type: Number, required: true, min: 1 },
  total: { type: Number, required: true, min: 1 },
  promoCode: { type: String, trim: true, uppercase: true },
  promoDiscount: { type: Number, default: 0, min: 0 },
  status: { type: String, enum: orderStatuses, default: "PENDING_PAYMENT", index: true },
  paymentId: { type: Schema.Types.ObjectId, ref: "Payment" },
  fulfillmentId: { type: Schema.Types.ObjectId, ref: "Fulfillment" },
  expiresAt: { type: Date, required: true, index: true },
  completedAt: Date,
  idempotencyKey: { type: String, required: true, unique: true },
}, { timestamps: true });

const paymentSchema = new Schema({
  orderId: { type: Schema.Types.ObjectId, ref: "Order", required: true, unique: true },
  kind: { type: String, enum: ["ORDER", "TOPUP", "VPS", "CLOUD"], default: "ORDER", index: true },
  telegramId: { type: String, index: true },
  vpsOrderId: { type: Schema.Types.ObjectId, ref: "VpsInstallOrder", unique: true, sparse: true },
  provider: { type: String, default: "gobiz" },
  providerReference: { type: String, required: true, unique: true },
  merchantId: { type: String, required: true },
  amount: { type: Number, required: true, min: 1 },
  baseAmount: { type: Number, required: true, min: 1 },
  uniqueCode: { type: Number, required: true, min: 0 },
  status: { type: String, enum: ["PENDING", "PAID", "EXPIRED", "CANCELLED"], default: "PENDING", index: true },
  paidAt: Date,
  expiresAt: { type: Date, required: true, index: true },
  webhookEventId: String,
  providerTransactionId: { type: String, unique: true, sparse: true },
  qrisPayload: { type: String, select: false },
  qrisImage: { type: String, select: false },
}, { timestamps: true });

const fulfillmentSchema = new Schema({
  orderId: { type: Schema.Types.ObjectId, ref: "Order", required: true, unique: true },
  provider: { type: String, required: true },
  status: { type: String, enum: ["PENDING", "PROCESSING", "FULFILLED", "FAILED"], default: "PENDING", index: true },
  attempts: { type: Number, default: 0, min: 0 },
  result: { type: String, select: false },
  error: String,
  startedAt: Date,
  completedAt: Date,
}, { timestamps: true });

const auditLogSchema = new Schema({
  actorId: { type: String, required: true, index: true },
  action: { type: String, required: true, index: true },
  resource: { type: String, required: true },
  resourceId: { type: String, required: true },
  metadata: { type: Schema.Types.Mixed, default: {} },
}, { timestamps: { createdAt: true, updatedAt: false } });

const promoCodeSchema = new Schema({
  code: { type: String, required: true, unique: true, uppercase: true, trim: true, index: true },
  discountType: { type: String, enum: ["FIXED", "PERCENTAGE"], required: true },
  discountValue: { type: Number, required: true, min: 0 },
  maxDiscount: { type: Number, min: 0 },
  minSpend: { type: Number, default: 0, min: 0 },
  quota: { type: Number, required: true, min: 1 },
  usedCount: { type: Number, default: 0, min: 0 },
  usedBy: { type: [String], default: [] },
  expiresAt: { type: Date, required: true },
  isActive: { type: Boolean, default: true, index: true },
}, { timestamps: true });
promoCodeSchema.index({ isActive: 1, expiresAt: 1 });

const restockAlertSchema = new Schema({
  productId: { type: Schema.Types.ObjectId, ref: "Product", required: true },
  userId: { type: String, required: true },
  chatId: { type: String, required: true },
  createdAt: { type: Date, default: Date.now },
});
restockAlertSchema.index({ productId: 1, userId: 1 }, { unique: true });
restockAlertSchema.index({ productId: 1 });

const walletLedgerSchema = new Schema({
  telegramId: { type: String, required: true, index: true },
  paymentId: { type: Schema.Types.ObjectId, ref: "Payment", unique: true, sparse: true },
  amount: { type: Number, required: true },
  kind: { type: String, enum: ["UNIQUE_CODE_CREDIT", "TOPUP_CREDIT", "VPS_INSTALL_CHARGE", "VPS_INSTALL_REFUND", "CLOUD_CHARGE", "CLOUD_REFUND"], required: true },
  referenceId: { type: String, unique: true, sparse: true },
}, { timestamps: { createdAt: true, updatedAt: false } });

export interface UserRecord {
  _id: Types.ObjectId;
  telegramId: string;
  username?: string;
  firstName: string;
  lastName?: string;
  balance: number;
  /** Version of the cloud VPS terms this buyer agreed to; absent when never agreed. */
  cloudTosVersion?: number;
  cloudTosAcceptedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProductRecord {
  _id: Types.ObjectId;
  name: string;
  category: string;
  description: string;
  price: number;
  isActive: boolean;
  fulfillmentType: "STOCK" | "CUSTOM";
  provider: string;
  providerProductId?: string;
  stock: string[];
  bulkDiscounts: { minQty: number; pricePerUnit: number }[];
  deliveryType: "CREDENTIAL" | "FILE" | "DYNAMIC_API" | "MANUAL_PREORDER";
  deliveryMessage: string;
  fileId?: string;
  fileUrl?: string;
  webhookUrl?: string;
  apiHeader?: Record<string, string>;
  warrantyDuration: number;
  warrantyUnit: "HOURS" | "DAYS" | "WEEKS" | "MONTHS" | "NONE";
  maxClaims: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface OrderItemRecord {
  productId: Types.ObjectId;
  name: string;
  unitPrice: number;
  quantity: number;
}

export interface OrderRecord {
  _id: Types.ObjectId;
  orderNumber: string;
  userId: Types.ObjectId;
  items: OrderItemRecord[];
  reservedStock: string[];
  subtotal: number;
  total: number;
  promoCode?: string;
  promoDiscount?: number;
  status: import("../../modules/orders/order-state.js").OrderStatus;
  paymentId?: Types.ObjectId;
  fulfillmentId?: Types.ObjectId;
  expiresAt: Date;
  completedAt?: Date;
  idempotencyKey: string;
  createdAt: Date;
}

export interface PaymentRecord {
  _id: Types.ObjectId;
  orderId: Types.ObjectId;
  kind?: "ORDER" | "TOPUP" | "VPS" | "CLOUD";
  telegramId?: string;
  vpsOrderId?: Types.ObjectId;
  provider: string;
  providerReference: string;
  merchantId: string;
  amount: number;
  baseAmount: number;
  uniqueCode: number;
  status: "PENDING" | "PAID" | "EXPIRED" | "CANCELLED";
  paidAt?: Date;
  expiresAt: Date;
  createdAt: Date;
  providerTransactionId?: string;
}

export interface FulfillmentRecord {
  _id: Types.ObjectId;
  orderId: Types.ObjectId;
  provider: string;
  status: "PENDING" | "PROCESSING" | "FULFILLED" | "FAILED";
  attempts: number;
  result?: string;
  error?: string;
}

import { BotConfigModel as BotConfigModelFromFile } from "../../models/BotConfig.js";
import { VpsImageModel as VpsImageModelFromFile } from "../../models/VpsImage.js";
import { VpsInstallOrderModel as VpsInstallOrderModelFromFile } from "../../models/VpsInstallOrder.js";
import { VpsFreeAccessModel as VpsFreeAccessModelFromFile } from "../../models/VpsFreeAccess.js";
export type { VpsImageRecord } from "../../models/VpsImage.js";
export type { VpsInstallOrderRecord } from "../../models/VpsInstallOrder.js";
export type { VpsFreeAccessRecord } from "../../models/VpsFreeAccess.js";

export const BotConfigModel = BotConfigModelFromFile;
export const UserModel = mongoose.model<UserRecord>("User", userSchema);
export const ProductModel = mongoose.model<ProductRecord>("Product", productSchema);
export const DigitalStockModel = mongoose.model("DigitalStock", digitalStockSchema);
export const CartModel = mongoose.model("Cart", cartSchema);
export const WarrantyClaimModel = mongoose.model("WarrantyClaim", warrantyClaimSchema);
export const OrderModel = mongoose.model<OrderRecord>("Order", orderSchema);
export const PaymentModel = mongoose.model<PaymentRecord>("Payment", paymentSchema);
export const FulfillmentModel = mongoose.model<FulfillmentRecord>("Fulfillment", fulfillmentSchema);
export const VpsImageModel = VpsImageModelFromFile;
export const VpsInstallOrderModel = VpsInstallOrderModelFromFile;
export const VpsFreeAccessModel = VpsFreeAccessModelFromFile;
export const AuditLogModel = mongoose.model("AuditLog", auditLogSchema);
export const WalletLedgerModel = mongoose.model("WalletLedger", walletLedgerSchema);
export const PromoCodeModel = mongoose.model("PromoCode", promoCodeSchema);

export const RestockAlertModel = mongoose.model("RestockAlert", restockAlertSchema);

export async function ensureWalletLedgerIndexes(): Promise<boolean> {
  const collection = WalletLedgerModel.collection;
  const indexes = await collection.indexes();
  let repaired = false;

  for (const field of ["paymentId", "referenceId"] as const) {
    const existing = indexes.find((candidate) => {
      const key = candidate.key as Record<string, unknown>;
      return Object.keys(key).length === 1 && key[field] === 1;
    });
    const isCorrect = existing?.unique === true && existing.sparse === true;

    if (isCorrect) continue;

    if (existing?.name) {
      await collection.dropIndex(existing.name);
    }

    // Null has the same unique-index key as a missing value in a non-sparse
    // index. These fields are optional, so remove legacy explicit nulls.
    await collection.updateMany(
      { [field]: { $type: 10 } },
      { $unset: { [field]: "" } },
    );

    await collection.createIndex(
      { [field]: 1 },
      { unique: true, sparse: true, name: `${field}_1` },
    );
    repaired = true;
  }

  return repaired;
}
