import { GrammyError, type InlineKeyboard } from "grammy";
import { CloudPlanModel, type CloudOsChoice, type CloudPlanRecord } from "../../models/Cloud.js";
import { VpsImageModel } from "../../models/VpsImage.js";
import { planSupportsImage } from "../../cloud/rules.js";
import { LINUX_OS, type CloudProviderName } from "../../cloud/types.js";
import type { AdminContext } from "../../modules/admin/panel.js";

/** Edits the pressed message; falls back to a new one when it cannot be edited (photo, too old). */
export async function show(ctx: AdminContext, text: string, keyboard: InlineKeyboard): Promise<void> {
  const options = { parse_mode: "HTML", reply_markup: keyboard } as const;
  if (ctx.callbackQuery?.message) {
    try {
      await ctx.editMessageText(text, options);
      return;
    } catch (error: unknown) {
      if (error instanceof GrammyError && error.description.includes("message is not modified")) return;
    }
  }
  await ctx.reply(text, options);
}

export async function osChoices(
  spec: { provider: CloudProviderName; vcpus: number; memoryMb: number; diskGb: number; windowsEnabled?: boolean }, family?: "linux" | "windows",
): Promise<(CloudOsChoice & { button: string })[]> {
  const choices: (CloudOsChoice & { button: string })[] = [];
  if (family !== "windows") {
    for (const os of LINUX_OS) choices.push({ osFamily: "linux", osKey: os.key, osName: os.name, imageId: null, button: "l:" + os.key });
  }
  // A warranty replacement asks for a family explicitly and stays possible after Windows sales are switched off.
  if (family === "windows" || (!family && spec.windowsEnabled)) {
    for (const image of await VpsImageModel.find({ isActive: true }).sort({ name: 1 }).lean()) {
      // Both providers boot in BIOS mode, so an image without a BIOS URL would fail after the server was already created.
      if (!/^https?:\/\//i.test(image.biosUrl) || !planSupportsImage(spec, image)) continue;
      choices.push({ osFamily: "windows", osKey: "windows", osName: image.name, imageId: image._id, button: "w:" + String(image._id) });
    }
  }
  return choices;
}

export async function activePlan(id: unknown): Promise<CloudPlanRecord | null> {
  return CloudPlanModel.findOne({ _id: id, isActive: true }).lean();
}
