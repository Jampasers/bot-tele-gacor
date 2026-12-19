import mongoose, { Schema, type Types } from "mongoose";

const vpsFreeAccessSchema = new Schema({
  telegramId: { type: String, required: true, unique: true, index: true, trim: true },
  expiresAt: { type: Date, default: null, index: true },
  grantedBy: { type: String, required: true, trim: true },
  note: { type: String, default: "", trim: true, maxlength: 200 },
  isActive: { type: Boolean, default: true, index: true },
}, { timestamps: true });

export interface VpsFreeAccessRecord {
  _id: Types.ObjectId;
  telegramId: string;
  expiresAt: Date | null;
  grantedBy: string;
  note: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export const VpsFreeAccessModel = mongoose.model<VpsFreeAccessRecord>("VpsFreeAccess", vpsFreeAccessSchema);
