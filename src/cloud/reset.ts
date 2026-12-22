import { BotConfigModel } from "../models/BotConfig.js";
import { CloudPlanModel } from "../models/Cloud.js";

/**
 * Removes every Cloud VPS product once, when warranty moved from products to global categories.
 * Running orders keep working: they carry their own copy of spec, price and warranty.
 */
export async function resetCloudPlansOnce(now = new Date()): Promise<number | null> {
  const config = await BotConfigModel.findOne().select("cloudPlansResetAt").lean();
  if (config?.cloudPlansResetAt) return null;
  const { deletedCount } = await CloudPlanModel.deleteMany({});
  await BotConfigModel.findOneAndUpdate({}, { $set: { cloudPlansResetAt: now } }, { upsert: true });
  return deletedCount;
}
