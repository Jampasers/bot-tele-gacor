import mongoose, { Schema, type Types } from "mongoose";
import { orderStatuses } from "../../modules/orders/order-state.js";

const userSchema = new Schema({
  telegramId: { type: String, required: true, unique: true, index: true },
  username: String,
  firstName: { type: String, required: true },
  lastName: String,
  balance: { type: Number, default: 0, min: 0 },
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

const vpsInstallOrderSchema = new Schema({
  orderNumber: { type: String, required: true, unique: true, index: true },
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  imageId: { type: Schema.Types.ObjectId, ref: "VpsImage", required: true },
  imageName: { type: String, required: true },
  imageUrl: { type: String, required: true },
  firmware: { type: String, enum: ["bios", "uefi"], required: true },
  price: { type: Number, required: true, min: 1 },
  sshHost: { type: String, required: true },
  sshPort: { type: Number, required: true, min: 1, max: 65535, default: 22 },
  sshUsername: { type: String, required: true },
  sshPasswordEncrypted: { type: String, select: false },
  status: { type: String, enum: ["PENDING_PAYMENT", "PAID", "PREFLIGHT_FAILED", "INSTALLING", "WAITING_BOOT", "CHECKING_RDP", "READY", "FAILED", "REFUNDED", "CANCELLED"], default: "PENDING_PAYMENT", index: true },
  currentStep: { type: String, default: "waiting_payment" },
  progress: { type: Number, default: 0, min: 0, max: 100 },
  logs: { type: [String], default: [] },
  failureReason: String,
  wallpaperUrl: String,
  paymentReference: { type: String, unique: true, sparse: true },
  paidAt: Date,
  completedAt: Date,
  testimonialSentAt: Date,
  testimonialMessageId: Number,
  testimonialError: String,
}, { timestamps: true });

const vpsImageSchema = new Schema({
  name: { type: String, required: true, trim: true },
  category: { type: String, enum: ["windows-server", "windows-client", "ghost-spectre", "custom"], required: true, index: true },
  description: { type: String, default: "" },
  biosUrl: { type: String, default: "" },
  uefiUrl: { type: String, default: "" },
  price: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  minStorageGB: { type: Number, required: true, min: 1 },
  minRamGB: { type: Number, required: true, min: 1 },
  minCpuCores: { type: Number, required: true, min: 1 },
  architecture: { type: String, enum: ["x64", "arm64", "any"], default: "x64" },
  wallpaperUrl: { type: String, default: "" },
  rdpUsername: { type: String, default: "" },
  rdpPasswordEncrypted: { type: String, select: false },
  checksum: { type: String, default: "" },
  checksumType: { type: String, enum: ["sha256", "sha512", ""], default: "" },
  isActive: { type: Boolean, default: true, index: true },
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
  kind: { type: String, enum: ["UNIQUE_CODE_CREDIT", "VPS_INSTALL_CHARGE", "VPS_INSTALL_REFUND"], required: true },
  referenceId: { type: String, unique: true, sparse: true },
}, { timestamps: { createdAt: true, updatedAt: false } });

export interface UserRecord {
  _id: Types.ObjectId;
  telegramId: string;
  username?: string;
  firstName: string;
  lastName?: string;
  balance: number;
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

export interface VpsImageRecord {
  _id: Types.ObjectId;
  name: string;
  category: "windows-server" | "windows-client" | "ghost-spectre" | "custom";
  description: string;
  biosUrl: string;
  uefiUrl: string;
  price: number;
  minStorageGB: number;
  minRamGB: number;
  minCpuCores: number;
  architecture: "x64" | "arm64" | "any";
  wallpaperUrl: string;
  rdpUsername: string;
  rdpPasswordEncrypted?: string;
  checksum: string;
  checksumType: "" | "sha256" | "sha512";
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface VpsInstallOrderRecord {
  _id: Types.ObjectId;
  orderNumber: string;
  userId: Types.ObjectId;
  imageId: Types.ObjectId;
  imageName: string;
  imageUrl: string;
  firmware: "bios" | "uefi";
  price: number;
  sshHost: string;
  sshPort: number;
  sshUsername: string;
  sshPasswordEncrypted?: string;
  status: string;
  currentStep: string;
  progress: number;
  logs: string[];
  failureReason?: string;
  wallpaperUrl?: string;
  paymentReference?: string;
  paidAt?: Date;
  completedAt?: Date;
  testimonialSentAt?: Date;
  testimonialMessageId?: number;
  testimonialError?: string;
  createdAt: Date;
  updatedAt: Date;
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

export const BotConfigModel = BotConfigModelFromFile;
export const UserModel = mongoose.model<UserRecord>("User", userSchema);
export const ProductModel = mongoose.model<ProductRecord>("Product", productSchema);
export const DigitalStockModel = mongoose.model("DigitalStock", digitalStockSchema);
export const CartModel = mongoose.model("Cart", cartSchema);
export const WarrantyClaimModel = mongoose.model("WarrantyClaim", warrantyClaimSchema);
export const OrderModel = mongoose.model<OrderRecord>("Order", orderSchema);
export const PaymentModel = mongoose.model<PaymentRecord>("Payment", paymentSchema);
export const FulfillmentModel = mongoose.model<FulfillmentRecord>("Fulfillment", fulfillmentSchema);
export const VpsImageModel = mongoose.model<VpsImageRecord>("VpsImage", vpsImageSchema);
export const VpsInstallOrderModel = mongoose.model<VpsInstallOrderRecord>("VpsInstallOrder", vpsInstallOrderSchema);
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
