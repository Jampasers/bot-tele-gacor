import mongoose, { Schema } from "mongoose";

export type ForceSubType = "group" | "channel";

export interface ForceSubTargetRecord {
  chatId: string;
  type: ForceSubType;
  name: string;
  link: string;
  enabled: boolean;
}

const forceSubTargetSchema = new Schema<ForceSubTargetRecord>(
  {
    chatId: { type: String, required: true, trim: true },
    type: { type: String, enum: ["group", "channel"], required: true },
    name: { type: String, required: true, trim: true },
    link: { type: String, default: "", trim: true },
    enabled: { type: Boolean, default: true },
  },
  { _id: true },
);

const botConfigSchema = new Schema(
  {
    forceSubEnabled: { type: Boolean, default: false },
    forceSubTargets: { type: [forceSubTargetSchema], default: [] },
    testimonialEnabled: { type: Boolean, default: false },
    testimonialChannel: { type: String, default: "", trim: true },
    testimonialLink: { type: String, default: "", trim: true },
    auditLogEnabled: { type: Boolean, default: false },
    auditLogChannel: { type: String, default: "", trim: true },
    auditLogLink: { type: String, default: "", trim: true },
    vpsInstallerPrice: { type: Number, default: null, min: 1, validate: Number.isSafeInteger },
    vpsDoBuyerEnabled: { type: Boolean, default: true },
    vpsGlobalWallpaperUrl: { type: String, default: "", trim: true },
    cloudTosText: { type: String, default: "", trim: true, maxlength: 3500 },
    cloudTosVersion: { type: Number, default: 0 },
    cloudPlansResetAt: { type: Date, default: null },
    paymentMerchantId: { type: String, default: "", trim: true },
    paymentGobizEmail: { type: String, default: "", trim: true },
    paymentGobizPasswordEncrypted: { type: String, default: "", select: false },
    paymentAccessTokenEncrypted: { type: String, default: "", select: false },
    paymentQrisStaticPayload: { type: String, default: "", trim: true },
    paymentExpiryMinutes: { type: Number, default: null, min: 1, max: 60 },
    paymentConfigVersion: { type: Number, default: 1 },
  },
  { timestamps: true, versionKey: false },
);

export interface BotConfigRecord {
  _id: mongoose.Types.ObjectId;
  forceSubEnabled: boolean;
  forceSubTargets: (ForceSubTargetRecord & { _id: mongoose.Types.ObjectId })[];
  testimonialEnabled: boolean;
  testimonialChannel: string;
  testimonialLink: string;
  auditLogEnabled: boolean;
  auditLogChannel: string;
  auditLogLink: string;
  vpsInstallerPrice: number | null;
  vpsDoBuyerEnabled?: boolean;
  vpsGlobalWallpaperUrl: string;
  cloudTosText?: string;
  cloudTosVersion?: number;
  cloudPlansResetAt?: Date | null;
  paymentMerchantId?: string;
  paymentGobizEmail?: string;
  paymentGobizPasswordEncrypted?: string;
  paymentAccessTokenEncrypted?: string;
  paymentQrisStaticPayload?: string;
  paymentExpiryMinutes?: number | null;
  paymentConfigVersion?: number;
}

botConfigSchema.statics.getOrCreate = async function () {
  let config = await this.findOne();
  if (!config) config = await this.create({});
  return config;
};

export const BotConfigModel = mongoose.model("BotConfig", botConfigSchema);
