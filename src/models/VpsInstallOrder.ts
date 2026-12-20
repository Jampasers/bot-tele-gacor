import mongoose, { Schema, type Types } from "mongoose";

const vpsInstallOrderSchema = new Schema({
  orderNumber: { type: String, required: true, unique: true, index: true },
  /** "cloud" marks internal installs for servers sold by the bot; they are not installer orders. */
  source: { type: String, enum: ["installer", "cloud"], default: "installer" },
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  provisionMode: { type: String, enum: ["MANUAL_SSH", "DIGITALOCEAN"], default: "MANUAL_SSH", index: true },
  osFamily: { type: String, enum: ["windows", "linux"], default: "windows" },
  imageId: { type: Schema.Types.ObjectId, ref: "VpsImage", required: false },
  imageName: { type: String, required: true },
  imageUrl: { type: String, default: "" },
  firmware: { type: String, enum: ["bios", "uefi", "auto"], default: "auto" },
  price: { type: Number, required: true, min: 0 },
  installChrome: { type: Boolean, default: false },
  sshHost: { type: String, default: "" },
  sshPort: { type: Number, required: true, min: 1, max: 65535, default: 22 },
  sshUsername: { type: String, default: "root" },
  sshPasswordEncrypted: { type: String, select: false },
  sshPrivateKeyEncrypted: { type: String, select: false },
  sshPassphraseEncrypted: { type: String, select: false },
  doRegion: { type: String },
  doRegionName: { type: String },
  doSize: { type: String },
  doSizeLabel: { type: String },
  doImageSlug: { type: String },
  doDropletId: { type: Number },
  doDropletName: { type: String },
  doAccountId: { type: String },
  doDeletedDropletIds: { type: [Number], default: [] },
  status: {
    type: String,
    enum: [
      "PENDING_PAYMENT",
      "PAID",
      "NEEDS_DO_TOKEN",
      "PROVISIONING_DO",
      "PREFLIGHT_FAILED",
      "INSTALLING",
      "WAITING_BOOT",
      "CHECKING_RDP",
      "READY",
      "FAILED",
      "REFUNDED",
      "CANCELLED",
    ],
    default: "PENDING_PAYMENT",
    index: true,
  },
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
  provisionMode: "MANUAL_SSH" | "DIGITALOCEAN";
  osFamily: "windows" | "linux";
  imageId?: Types.ObjectId;
  imageName: string;
  imageUrl: string;
  firmware: "bios" | "uefi" | "auto";
  price: number;
  installChrome: boolean;
  sshHost: string;
  sshPort: number;
  sshUsername: string;
  sshPasswordEncrypted?: string;
  sshPrivateKeyEncrypted?: string;
  sshPassphraseEncrypted?: string;
  doRegion?: string;
  doRegionName?: string;
  doSize?: string;
  doSizeLabel?: string;
  doImageSlug?: string;
  doDropletId?: number;
  doDropletName?: string;
  doAccountId?: string;
  doDeletedDropletIds?: number[];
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
