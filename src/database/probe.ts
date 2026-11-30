import mongoose, { Schema, type Types } from "mongoose";
const schema = new Schema({ telegramId: { type: String, required: true, unique: true } }, { timestamps: true });
interface User { _id: Types.ObjectId; telegramId: string }
export const UserModel = mongoose.model<User>("User", schema);
