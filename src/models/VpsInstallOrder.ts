import mongoose, { Schema, type Types } from "mongoose";

const vpsInstallOrderSchema = new Schema({
  orderNumber: { type: String, required: true, unique: true, index: true },
  /** "cloud" marks internal installs for servers sold by the bot; they are not installer orders. */
  source: { type: String, enum: ["installer", "cloud"], default: "installer" },
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  imageId: { type: Schema.Types.ObjectId, ref: "VpsImage", required: true },
  imageName: { type: String, required: true },
  imageUrl: { type: String, required: true },
  firmware: { type: String, enum: ["bios", "uefi"], required: true },
  price: { type: Number, required: true, min: 0 },
  installChrome: { type: Boolean, default: false },
  sshHost: { type: String, required: true },
  sshPort: { type: Number, required: true, min: 1, max: 65535, default: 22 },
  sshUsername: { type: String, required: true },
  sshPasswordEncrypted: { type: String, select: false },
  sshPrivateKeyEncrypted: { type: String, select: false },
  sshPassphraseEncrypted: { type: String, select: false },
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

export interface VpsInstallOrderRecord {
  _id: Types.ObjectId;
  orderNumber: string;
  source?: "installer" | "cloud";
  userId: Types.ObjectId;
  imageId: Types.ObjectId;
  imageName: string;
  imageUrl: string;
  firmware: "bios" | "uefi";
  price: number;
  installChrome: boolean;
  sshHost: string;
  sshPort: number;
  sshUsername: string;
  sshPasswordEncrypted?: string;
  sshPrivateKeyEncrypted?: string;
  sshPassphraseEncrypted?: string;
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

export const VpsInstallOrderModel = mongoose.model<VpsInstallOrderRecord>("VpsInstallOrder", vpsInstallOrderSchema);
