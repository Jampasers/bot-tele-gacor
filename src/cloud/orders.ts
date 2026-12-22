import { randomBytes } from "node:crypto";
import mongoose, { type ClientSession, type Types } from "mongoose";
import { AuditLogModel, PaymentModel, UserModel, WalletLedgerModel } from "../database/models/index.js";
import {
  CloudClaimModel, CloudOrderModel, CloudServerModel,
  type CloudOrderRecord, type CloudOsChoice, type CloudPlanRecord, type CloudServerRecord, type CloudWarrantyRecord,
} from "../models/Cloud.js";
import { warrantyFits, warrantyFor } from "./rules.js";
import { allocateUniqueAmount, type Settlement } from "../modules/payments/settlement.js";
import { encryptSecret } from "../vps/crypto.js";
import { generatePassword } from "../vps/windowsInstaller.js";

export interface CloudDraft {
  telegramId: string;
  idempotencyKey: string;
  plan: CloudPlanRecord;
  days: number;
  region: string;
  os: CloudOsChoice;
  /** Null when the store has no warranty category the buyer could pick. */
  warranty: CloudWarrantyRecord | null;
}
export type CheckoutResult =
  | { ok: true; order: CloudOrderRecord; serverId: string }
  | { ok: false; reason: "duplicate" | "insufficient_balance" | "no_user" };

class Abort extends Error {
  constructor(readonly reason: "insufficient_balance" | "no_user") { super(reason); }
}

export function isDuplicateKey(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11000;
}

export async function transaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => work(session));
  } finally {
    await session.endSession();
  }
}

export function draftTotal(plan: Pick<CloudPlanRecord, "prices" | "windowsFee">, days: number, family: "linux" | "windows", warrantyFee = 0): number {
  const price = plan.prices.find((item) => item.days === days)?.price;
  if (!price) throw new Error("Durasi tidak tersedia.");
  return price + (family === "windows" ? plan.windowsFee : 0) + warrantyFee;
}

function orderFields(draft: CloudDraft, userId: Types.ObjectId, paymentMethod: "balance" | "qris") {
  const { plan } = draft;
  const chosen = plan.prices.find((item) => item.days === draft.days);
  const region = plan.regions.find((item) => item.slug === draft.region);
  const { warranty } = draft;
  if (!plan.isActive || !chosen || !region || (warranty && (!warranty.isActive || !warrantyFits(warranty, chosen.days)))) throw new Error("Pilihan VPS sudah tidak tersedia.");
  const terms = warranty ? warrantyFor(warranty, chosen.days) : { warrantyDays: 0, maxClaims: 0 };
  return {
    orderNumber: "CVM-" + randomBytes(5).toString("hex").toUpperCase(),
    idempotencyKey: draft.idempotencyKey, userId, telegramId: draft.telegramId, planId: plan._id,
    provider: plan.provider, size: plan.size, vcpus: plan.vcpus, memoryMb: plan.memoryMb, diskGb: plan.diskGb,
    region: region.slug, regionName: region.name,
    osFamily: draft.os.osFamily, osKey: draft.os.osKey, osName: draft.os.osName, imageId: draft.os.imageId ?? null, installChrome: draft.os.osFamily === "windows" && draft.os.installChrome === true,
    days: chosen.days, ...terms,
    warrantyId: warranty?._id ?? null, warrantyName: warranty?.name ?? "", warrantyFee: warranty?.fee ?? 0,
    price: draftTotal(plan, draft.days, draft.os.osFamily, warranty?.fee ?? 0), paymentMethod,
  };
}

export async function createServerRecord(
  order: CloudOrderRecord, sequence: number, session: ClientSession,
  choice: CloudOsChoice & { region: string; regionName: string }, claimId?: Types.ObjectId,
): Promise<CloudServerRecord> {
  const server = new CloudServerModel({
    orderId: order._id, claimId: claimId ?? null, sequence, name: `${order.orderNumber.toLowerCase()}-${sequence}`,
    provider: order.provider, size: order.size, region: choice.region, regionName: choice.regionName,
    osFamily: choice.osFamily, osKey: choice.osKey, osName: choice.osName, imageId: choice.imageId ?? null, installChrome: choice.osFamily === "windows" && choice.installChrome === true,
    rootPasswordEncrypted: encryptSecret(generatePassword()),
    ...(choice.osFamily === "windows" ? { windowsPasswordEncrypted: encryptSecret(generatePassword()) } : {}),
  });
  await server.save({ session });
  return server.toObject();
}

/** Charge, order and server record commit together or not at all. */
export async function createBalanceOrder(draft: CloudDraft): Promise<CheckoutResult> {
  try {
    return await transaction(async (session): Promise<CheckoutResult> => {
      const user = await UserModel.findOne({ telegramId: draft.telegramId }).session(session).lean();
      if (!user) throw new Abort("no_user");
      const created = new CloudOrderModel({ ...orderFields(draft, user._id, "balance"), status: "PAID", paidAt: new Date() });
      await created.save({ session });
      const order: CloudOrderRecord = created.toObject();
      const charged = await UserModel.updateOne({ _id: user._id, balance: { $gte: order.price } }, { $inc: { balance: -order.price } }, { session });
      if (charged.modifiedCount !== 1) throw new Abort("insufficient_balance");
      await WalletLedgerModel.create([{ telegramId: draft.telegramId, amount: -order.price, kind: "CLOUD_CHARGE", referenceId: order.orderNumber }], { session });
      const server = await createServerRecord(order, 1, session, order);
      return { ok: true, order, serverId: String(server._id) };
    });
  } catch (error: unknown) {
    if (error instanceof Abort) return { ok: false, reason: error.reason };
    if (isDuplicateKey(error)) return { ok: false, reason: "duplicate" };
    throw error;
  }
}

export interface InvoiceGateway {
  getActiveMerchantId(): Promise<string>;
  createInvoice(input: { amount: number; reference: string }): Promise<{ payload: string; imageDataUri: string; expiresAt: Date }>;
}
export type QrisResult =
  | { ok: true; order: CloudOrderRecord; paymentId: string; amount: number; expiresAt: Date; imageDataUri: string }
  | { ok: false; reason: "duplicate" | "no_user" };

export async function createQrisOrder(draft: CloudDraft, gateway: InvoiceGateway): Promise<QrisResult> {
  const user = await UserModel.findOne({ telegramId: draft.telegramId }).lean();
  if (!user) return { ok: false, reason: "no_user" };
  if (await CloudOrderModel.exists({ idempotencyKey: draft.idempotencyKey })) return { ok: false, reason: "duplicate" };
  const fields = orderFields(draft, user._id, "qris");
  const merchantId = await gateway.getActiveMerchantId();
  const pending = await PaymentModel.find({ status: "PENDING", expiresAt: { $gt: new Date() } }).select("amount").lean();
  const amount = allocateUniqueAmount(fields.price, new Set(pending.map((payment) => payment.amount)));
  const invoice = await gateway.createInvoice({ amount, reference: fields.orderNumber });
  try {
    return await transaction(async (session): Promise<QrisResult> => {
      const created = new CloudOrderModel({ ...fields, status: "PENDING_PAYMENT" });
      await created.save({ session });
      const order: CloudOrderRecord = created.toObject();
      const payment = new PaymentModel({
        orderId: order._id, kind: "CLOUD", telegramId: draft.telegramId, provider: "gobiz", providerReference: order.orderNumber,
        merchantId, amount, baseAmount: order.price, uniqueCode: amount - order.price, status: "PENDING",
        expiresAt: invoice.expiresAt, qrisPayload: invoice.payload, qrisImage: invoice.imageDataUri,
      });
      await payment.save({ session });
      return { ok: true, order, paymentId: String(payment._id), amount, expiresAt: invoice.expiresAt, imageDataUri: invoice.imageDataUri };
    });
  } catch (error: unknown) {
    if (isDuplicateKey(error)) return { ok: false, reason: "duplicate" };
    throw error;
  }
}

/** Returns the new server id exactly once per payment, or null when it was already settled. */
export async function applyCloudSettlement(input: { paymentId: string; transactionId: string; settlement: Settlement }): Promise<string | null> {
  try {
    return await transaction(async (session): Promise<string | null> => {
      const payment = await PaymentModel.findOneAndUpdate(
        { _id: input.paymentId, kind: "CLOUD", status: "PENDING", amount: input.settlement.amount, merchantId: input.settlement.merchantId },
        { $set: { status: "PAID", paidAt: new Date(input.settlement.paidAt), providerTransactionId: input.transactionId } },
        { new: true, session },
      ).lean();
      if (!payment) return null;
      const order = await CloudOrderModel.findOneAndUpdate(
        { _id: payment.orderId, status: "PENDING_PAYMENT" },
        { $set: { status: "PAID", paidAt: new Date(input.settlement.paidAt) } },
        { new: true, session },
      ).lean();
      if (!order) throw new Error("Paid cloud payment has no pending order");
      if (payment.uniqueCode > 0) {
        await UserModel.updateOne({ telegramId: order.telegramId }, { $inc: { balance: payment.uniqueCode } }, { session });
        await WalletLedgerModel.create([{ telegramId: order.telegramId, paymentId: payment._id, amount: payment.uniqueCode, kind: "UNIQUE_CODE_CREDIT" }], { session });
      }
      await AuditLogModel.create([{ actorId: "gobiz", action: "CLOUD_PAYMENT_SETTLED", resource: "cloud_order", resourceId: String(order._id), metadata: { transactionId: input.transactionId, amount: payment.amount } }], { session });
      return String((await createServerRecord(order, 1, session, order))._id);
    });
  } catch (error: unknown) {
    if (isDuplicateKey(error)) return null;
    throw error;
  }
}

export async function cancelUnpaidCloudOrder(paymentId: string, status: "CANCELLED" | "EXPIRED", telegramId?: string): Promise<boolean> {
  return transaction(async (session) => {
    const payment = await PaymentModel.findOneAndUpdate(
      { _id: paymentId, kind: "CLOUD", status: "PENDING", ...(telegramId ? { telegramId } : {}) }, { $set: { status } }, { session },
    ).lean();
    if (!payment) return false;
    await CloudOrderModel.updateOne(
      { _id: payment.orderId, status: "PENDING_PAYMENT" },
      { $set: { status: "CANCELLED", failureReason: status === "EXPIRED" ? "Invoice kedaluwarsa" : "Dibatalkan buyer" } },
      { session },
    );
    return true;
  });
}

/** Ends an order without giving money back, for buyers who broke the terms. The sweep deletes the servers. */
export async function terminateCloudOrder(orderId: string | Types.ObjectId, reason: string): Promise<CloudOrderRecord | null> {
  return transaction(async (session): Promise<CloudOrderRecord | null> => {
    const order = await CloudOrderModel.findOneAndUpdate(
      { _id: orderId, status: { $in: ["PAID", "REVIEW", "ACTIVE"] } }, { $set: { status: "DELETING", failureReason: reason } }, { new: true, session },
    ).lean();
    if (!order) return null;
    await CloudServerModel.updateMany({ orderId: order._id, status: { $ne: "DELETED" } }, { $set: { status: "DELETING" } }, { session });
    await CloudClaimModel.updateMany({ orderId: order._id, open: true }, { $set: { status: "CLOSED", note: reason }, $unset: { open: "" } }, { session });
    return order;
  });
}

/** The status change, the credit and the instruction to delete servers are one transaction, so a refund cannot repeat. */
export async function refundCloudOrder(orderId: string | Types.ObjectId, reason: string): Promise<CloudOrderRecord | null> {
  return transaction(async (session): Promise<CloudOrderRecord | null> => {
    const order = await CloudOrderModel.findOneAndUpdate(
      { _id: orderId, status: { $in: ["PAID", "REVIEW", "ACTIVE"] } },
      { $set: { status: "REFUNDED", failureReason: reason.slice(0, 500), completedAt: new Date() } },
      { new: true, session },
    ).lean();
    if (!order) return null;
    const credited = await UserModel.updateOne({ _id: order.userId }, { $inc: { balance: order.price } }, { session });
    if (credited.modifiedCount !== 1) throw new Error("Refund target user not found");
    await WalletLedgerModel.create([{ telegramId: order.telegramId, amount: order.price, kind: "CLOUD_REFUND", referenceId: order.orderNumber + ":refund" }], { session });
    await CloudServerModel.updateMany({ orderId: order._id, status: { $ne: "DELETED" } }, { $set: { status: "DELETING" } }, { session });
    await CloudClaimModel.updateMany({ orderId: order._id, open: true }, { $set: { status: "CLOSED", note: "Order direfund" }, $unset: { open: "" } }, { session });
    return order;
  });
}
