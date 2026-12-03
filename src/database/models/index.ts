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
  name: { type: String, required: true, trim: true },
  description: { type: String, default: "" },
  price: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  isActive: { type: Boolean, default: true, index: true },
  provider: { type: String, default: "internal-stock" },
  providerProductId: String,
  stock: { type: [String], default: [] },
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

const auditLogSchema = new Schema({
  actorId: { type: String, required: true, index: true },
  action: { type: String, required: true, index: true },
  resource: { type: String, required: true },
  resourceId: { type: String, required: true },
  metadata: { type: Schema.Types.Mixed, default: {} },
}, { timestamps: { createdAt: true, updatedAt: false } });

const walletLedgerSchema = new Schema({
  telegramId: { type: String, required: true, index: true },
  paymentId: { type: Schema.Types.ObjectId, ref: "Payment", required: true, unique: true },
  amount: { type: Number, required: true, min: 0 },
  kind: { type: String, enum: ["UNIQUE_CODE_CREDIT"], required: true },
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
  description: string;
  price: number;
  isActive: boolean;
  provider: string;
  providerProductId?: string;
  stock: string[];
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

export interface FulfillmentRecord {
  _id: Types.ObjectId;
  orderId: Types.ObjectId;
  provider: string;
  status: "PENDING" | "PROCESSING" | "FULFILLED" | "FAILED";
  attempts: number;
  result?: string;
  error?: string;
}

export const UserModel = mongoose.model<UserRecord>("User", userSchema);
export const ProductModel = mongoose.model<ProductRecord>("Product", productSchema);
export const OrderModel = mongoose.model<OrderRecord>("Order", orderSchema);
export const PaymentModel = mongoose.model<PaymentRecord>("Payment", paymentSchema);
export const FulfillmentModel = mongoose.model<FulfillmentRecord>("Fulfillment", fulfillmentSchema);
export const AuditLogModel = mongoose.model("AuditLog", auditLogSchema);
export const WalletLedgerModel = mongoose.model("WalletLedger", walletLedgerSchema);
