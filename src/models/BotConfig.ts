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
    vpsGlobalWallpaperUrl: { type: String, default: "", trim: true },
    vpsGlobalWallpaperFileId: { type: String, default: "", trim: true },
    vpsGlobalWallpaperFilename: { type: String, default: "", trim: true },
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
  vpsGlobalWallpaperUrl: string;
  vpsGlobalWallpaperFileId: string;
  vpsGlobalWallpaperFilename: string;
}

botConfigSchema.statics.getOrCreate = async function () {
  let config = await this.findOne();
  if (!config) config = await this.create({});
  return config;
};

export const BotConfigModel = mongoose.model("BotConfig", botConfigSchema);
