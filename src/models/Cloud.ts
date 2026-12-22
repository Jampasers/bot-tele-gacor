import mongoose, { Schema, type Types } from "mongoose";
import { cloudProviderNames, type CloudProviderName } from "../cloud/types.js";
import type { PlanPrice } from "../cloud/rules.js";

const provider = { type: String, enum: cloudProviderNames, required: true } as const;

export interface CloudCredentialRecord {
  _id: Types.ObjectId;
  provider: CloudProviderName;
  label: string;
  tokenEncrypted?: string;
  identity: string;
  accountName: string;
  priority: number;
  enabled: boolean;
  status: "active" | "warning" | "locked" | "unknown" | "invalid";
  serverLimit: number | null;
  manualLimit: number | null;
  usedServers: number;
  foreignServers: number;
  reservations: string[];
  trafficUsedGb: number | null;
  trafficQuotaGb: number | null;
  lastError: string;
  checkedAt?: Date;
  alerts: string[];
}
const credentialSchema = new Schema({
  provider,
  label: { type: String, required: true, trim: true, maxlength: 40 },
  tokenEncrypted: { type: String, required: true, select: false },
  identity: { type: String, required: true },
  accountName: { type: String, default: "" },
  priority: { type: Number, default: 100 },
  enabled: { type: Boolean, default: true },
  status: { type: String, enum: ["active", "warning", "locked", "unknown", "invalid"], default: "unknown" },
  serverLimit: { type: Number, default: null },
  manualLimit: { type: Number, default: null, min: 0 },
  usedServers: { type: Number, default: 0 },
  foreignServers: { type: Number, default: 0 },
  // One entry per store server occupying a slot, from just before create until deletion is confirmed.
  reservations: { type: [String], default: [] },
  trafficUsedGb: { type: Number, default: null },
  trafficQuotaGb: { type: Number, default: null },
  lastError: { type: String, default: "" },
  checkedAt: Date,
  alerts: { type: [String], default: [] },
}, { timestamps: true });
credentialSchema.index({ provider: 1, identity: 1 }, { unique: true });

export interface CloudPlanRecord {
  _id: Types.ObjectId;
  provider: CloudProviderName;
  size: string;
  vcpus: number;
  memoryMb: number;
  diskGb: number;
  monthlyUsd: number;
  regions: { slug: string; name: string }[];
  prices: PlanPrice[];
  windowsFee: number;
  windowsEnabled: boolean;
  isActive: boolean;
}
const planSchema = new Schema({
  provider,
  size: { type: String, required: true },
  vcpus: { type: Number, required: true },
  memoryMb: { type: Number, required: true },
  diskGb: { type: Number, required: true },
  monthlyUsd: { type: Number, required: true },
  regions: { type: [new Schema({ slug: String, name: String }, { _id: false })], default: [] },
  prices: { type: [new Schema({
    days: { type: Number, required: true, min: 1 },
    price: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  }, { _id: false })], default: [] },
  windowsFee: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  windowsEnabled: { type: Boolean, default: true },
  isActive: { type: Boolean, default: false, index: true },
}, { timestamps: true });
planSchema.index({ provider: 1, size: 1 }, { unique: true });

/** Global warranty options the buyer picks from. Orders copy the values, so edits only affect new orders. */
export interface CloudWarrantyRecord {
  _id: Types.ObjectId;
  name: string;
  /** 0 means no warranty, unless fullTerm is set. */
  days: number;
  /** Warranty for the whole active period, whatever duration was bought. */
  fullTerm: boolean;
  maxClaims: number;
  fee: number;
  isActive: boolean;
}
const warrantySchema = new Schema({
  name: { type: String, required: true, trim: true, maxlength: 40 },
  days: { type: Number, required: true, min: 0, max: 365, validate: Number.isSafeInteger },
  fullTerm: { type: Boolean, default: false },
  maxClaims: { type: Number, default: 0, min: 0, max: 20, validate: Number.isSafeInteger },
  fee: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  isActive: { type: Boolean, default: true },
}, { timestamps: true });

export const cloudOrderStatuses = ["PENDING_PAYMENT", "PAID", "ACTIVE", "REVIEW", "DELETING", "EXPIRED", "REFUNDED", "CANCELLED"] as const;
export type CloudOrderStatus = (typeof cloudOrderStatuses)[number];

export interface CloudOsChoice { osFamily: "linux" | "windows"; osKey: string; osName: string; imageId?: Types.ObjectId | null; installChrome?: boolean }
const osFields = {
  osFamily: { type: String, enum: ["linux", "windows"], required: true },
  osKey: { type: String, required: true },
  osName: { type: String, required: true },
  imageId: { type: Schema.Types.ObjectId, ref: "VpsImage", default: null },
  installChrome: { type: Boolean, default: false },
} as const;

export interface CloudOrderRecord extends CloudOsChoice {
  _id: Types.ObjectId;
  orderNumber: string;
  idempotencyKey: string;
  userId: Types.ObjectId;
  telegramId: string;
  planId: Types.ObjectId;
  provider: CloudProviderName;
  size: string;
  vcpus: number;
  memoryMb: number;
  diskGb: number;
  region: string;
  regionName: string;
  days: number;
  warrantyDays: number;
  maxClaims: number;
  warrantyId?: Types.ObjectId | null;
  warrantyName?: string;
  warrantyFee?: number;
  price: number;
  paymentMethod: "balance" | "qris";
  status: CloudOrderStatus;
  currentServerId?: Types.ObjectId | null;
  readyAt?: Date;
  warrantyUntil?: Date | null;
  expiresAt?: Date;
  replacements: number;
  lastClaimAt?: Date;
  reminders: string[];
  failureReason?: string;
  createdAt: Date;
}
const orderSchema = new Schema({
  orderNumber: { type: String, required: true, unique: true },
  idempotencyKey: { type: String, required: true, unique: true },
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  telegramId: { type: String, required: true, index: true },
  planId: { type: Schema.Types.ObjectId, ref: "CloudPlan", required: true },
  provider,
  size: { type: String, required: true },
  vcpus: Number, memoryMb: Number, diskGb: Number,
  region: { type: String, required: true },
  regionName: { type: String, default: "" },
  ...osFields,
  days: { type: Number, required: true, min: 1 },
  warrantyDays: { type: Number, default: 0, min: 0 },
  maxClaims: { type: Number, default: 1, min: 0 },
  warrantyId: { type: Schema.Types.ObjectId, ref: "CloudWarranty", default: null },
  warrantyName: { type: String, default: "" },
  warrantyFee: { type: Number, default: 0, min: 0 },
  price: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  paymentMethod: { type: String, enum: ["balance", "qris"], required: true },
  status: { type: String, enum: cloudOrderStatuses, default: "PENDING_PAYMENT" },
  currentServerId: { type: Schema.Types.ObjectId, ref: "CloudServer", default: null },
  paidAt: Date, readyAt: Date, warrantyUntil: Date, expiresAt: Date, completedAt: Date,
  replacements: { type: Number, default: 0, min: 0 },
  lastClaimAt: Date,
  reminders: { type: [String], default: [] },
  failureReason: String,
}, { timestamps: true });
orderSchema.index({ status: 1, expiresAt: 1 });

export const cloudServerStatuses = ["QUEUED", "CREATING", "BOOTING", "INSTALLING", "READY", "REVIEW", "DELETING", "DELETED"] as const;
export type CloudServerStatus = (typeof cloudServerStatuses)[number];

export const cloudStages = ["create", "boot", "network", "prepare", "write", "first_boot"] as const;
export type CloudStage = (typeof cloudStages)[number];

export interface CloudServerRecord extends CloudOsChoice {
  _id: Types.ObjectId;
  orderId: Types.ObjectId;
  claimId?: Types.ObjectId | null;
  sequence: number;
  /** 1 for the first server of a purchase or claim; higher when it replaces an unreachable one. */
  attempt?: number;
  name: string;
  provider: CloudProviderName;
  size: string;
  region: string;
  regionName: string;
  status: CloudServerStatus;
  credentialId?: Types.ObjectId | null;
  triedCredentialIds: Types.ObjectId[];
  providerServerId?: string | null;
  ip?: string | null;
  rootPasswordEncrypted?: string;
  windowsPasswordEncrypted?: string;
  createRequestedAt?: Date | null;
  bootStartedAt?: Date | null;
  /** SSH timeouts in a row; any other answer resets it. */
  noAnswerCount?: number;
  installOrderId?: Types.ObjectId | null;
  rebootedAt?: Date | null;
  diskBootAt?: Date | null;
  readyAt?: Date;
  stage?: CloudStage | null;
  stageAt?: Date | null;
  progressMessageId?: number | null;
  events?: { at: Date; text: string }[];
  error: string;
  alertedAt?: Date | null;
  trafficInBytes: number;
  trafficOutBytes: number;
  trafficEstimated: boolean;
  trafficAt?: Date | null;
}
const serverSchema = new Schema({
  orderId: { type: Schema.Types.ObjectId, ref: "CloudOrder", required: true },
  claimId: { type: Schema.Types.ObjectId, ref: "CloudWarrantyClaim", default: null },
  sequence: { type: Number, required: true, min: 1 },
  attempt: { type: Number, default: 1, min: 1 },
  name: { type: String, required: true, unique: true },
  provider,
  size: { type: String, required: true },
  region: { type: String, required: true },
  regionName: { type: String, default: "" },
  ...osFields,
  status: { type: String, enum: cloudServerStatuses, default: "QUEUED", index: true },
  credentialId: { type: Schema.Types.ObjectId, ref: "CloudCredential", default: null },
  triedCredentialIds: { type: [Schema.Types.ObjectId], default: [] },
  providerServerId: { type: String, default: null },
  ip: { type: String, default: null },
  rootPasswordEncrypted: { type: String, select: false },
  windowsPasswordEncrypted: { type: String, select: false },
  createRequestedAt: { type: Date, default: null },
  bootStartedAt: { type: Date, default: null },
  noAnswerCount: { type: Number, default: 0, min: 0 },
  installOrderId: { type: Schema.Types.ObjectId, ref: "VpsInstallOrder", default: null },
  rebootedAt: { type: Date, default: null },
  diskBootAt: { type: Date, default: null },
  readyAt: Date,
  stage: { type: String, enum: [...cloudStages, null], default: null },
  stageAt: { type: Date, default: null },
  progressMessageId: { type: Number, default: null },
  events: { type: [{ _id: false, at: Date, text: String }], default: [] },
  error: { type: String, default: "" },
  alertedAt: { type: Date, default: null },
  trafficInBytes: { type: Number, default: 0 },
  trafficOutBytes: { type: Number, default: 0 },
  trafficEstimated: { type: Boolean, default: false },
  trafficAt: { type: Date, default: null },
}, { timestamps: true });
serverSchema.index({ orderId: 1, sequence: 1 }, { unique: true });

export const cloudClaimStatuses = ["CHECKING", "RECOVERING", "OFFERED", "REPLACING", "REPLACED", "REJECTED", "RECOVERED", "NEEDS_ADMIN", "CLOSED"] as const;
export type CloudClaimStatus = (typeof cloudClaimStatuses)[number];
export interface CloudClaimRecord {
  _id: Types.ObjectId;
  orderId: Types.ObjectId;
  serverId: Types.ObjectId;
  newServerId?: Types.ObjectId | null;
  telegramId: string;
  status: CloudClaimStatus;
  open?: boolean;
  recoveryTried: boolean;
  attempts: number;
  access: string;
  providerState: string;
  note: string;
  adminId?: string;
  createdAt: Date;
}
const claimSchema = new Schema({
  orderId: { type: Schema.Types.ObjectId, ref: "CloudOrder", required: true },
  serverId: { type: Schema.Types.ObjectId, ref: "CloudServer", required: true },
  newServerId: { type: Schema.Types.ObjectId, ref: "CloudServer", default: null },
  telegramId: { type: String, required: true },
  status: { type: String, enum: cloudClaimStatuses, default: "CHECKING", index: true },
  open: { type: Boolean },
  recoveryTried: { type: Boolean, default: false },
  attempts: { type: Number, default: 0 },
  access: { type: String, default: "" },
  providerState: { type: String, default: "" },
  note: { type: String, default: "" },
  adminId: String,
}, { timestamps: true });
// Database-level guarantee that one order has at most one running claim.
claimSchema.index({ orderId: 1 }, { unique: true, partialFilterExpression: { open: true } });

export const CloudCredentialModel = mongoose.model<CloudCredentialRecord>("CloudCredential", credentialSchema);
export const CloudPlanModel = mongoose.model<CloudPlanRecord>("CloudPlan", planSchema);
export const CloudWarrantyModel = mongoose.model<CloudWarrantyRecord>("CloudWarranty", warrantySchema);
export const CloudOrderModel = mongoose.model<CloudOrderRecord>("CloudOrder", orderSchema);
export const CloudServerModel = mongoose.model<CloudServerRecord>("CloudServer", serverSchema);
export const CloudClaimModel = mongoose.model<CloudClaimRecord>("CloudWarrantyClaim", claimSchema);
