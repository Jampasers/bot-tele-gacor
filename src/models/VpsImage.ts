import mongoose, { Schema, type Types } from "mongoose";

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
  avgInstallDurationMs: { type: Number, default: 0, min: 0 },
  installDurationCount: { type: Number, default: 0, min: 0 },
  isActive: { type: Boolean, default: true, index: true },
}, { timestamps: true });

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
  avgInstallDurationMs?: number;
  installDurationCount?: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export const VpsImageModel = mongoose.model<VpsImageRecord>("VpsImage", vpsImageSchema);
