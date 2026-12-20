import type { Queue } from "bullmq";
import { GrammyError, type Bot } from "grammy";
import { loadConfig } from "../config/env.js";
import { UserModel, VpsImageModel, VpsInstallOrderModel } from "../database/models/index.js";
import { CloudServerModel } from "../models/Cloud.js";
import type { AdminContext } from "../modules/admin/panel.js";
import { sendCloudVpsTestimonial } from "../services/testimonial-channel.js";
import { logger } from "../shared/logger.js";
import { encryptSecret } from "../vps/crypto.js";
import { installVps } from "../vps/installer.js";
import { loadVpsInstallerSettings, resolveVpsWallpaperUrl } from "../vps/settings.js";
import { SshNoAnswerError, testSsh } from "../vps/ssh.js";
import type { QueueName, QueuePayload } from "../workers/queues/index.js";
import type { CloudDeps, WindowsInstallJob } from "./deps.js";
import { formatSpec } from "./messages.js";
import { createProvider } from "./providers/index.js";
import { probeServer, tcpAnswers } from "./reachability.js";

/** Reuses the existing Windows installer directly, so its own queue, refund buttons and installer testimonial never fire. */
async function installWindows(job: WindowsInstallJob): Promise<void> {
  const { server, order } = job;
  const image = await VpsImageModel.findById(server.imageId).lean();
  if (!image) throw new Error("Image Windows sudah tidak ada.");
  let installOrderId = server.installOrderId;
  if (!installOrderId) {
    const settings = await loadVpsInstallerSettings();
    const record = await VpsInstallOrderModel.create({
      orderNumber: server.name, source: "cloud", userId: order.userId, imageId: image._id, imageName: image.name,
      imageUrl: image.biosUrl || image.uefiUrl, firmware: image.biosUrl ? "bios" : "uefi", price: 0, installChrome: server.installChrome === true,
      sshHost: job.ip, sshPort: 22, sshUsername: "root", sshPasswordEncrypted: encryptSecret(job.rootPassword),
      status: "INSTALLING", currentStep: "starting", wallpaperUrl: resolveVpsWallpaperUrl(settings.globalWallpaperUrl, image.wallpaperUrl),
    });
    installOrderId = record._id;
    await CloudServerModel.updateOne({ _id: server._id }, { $set: { installOrderId } });
  }
  try {
    await installVps(String(installOrderId), async (progress, step, log) => {
      if (step === "reboot") await job.onReboot();
      job.onStep(step);
      void VpsInstallOrderModel.updateOne({ _id: installOrderId }, { $set: { currentStep: step, progress }, $push: { logs: log } }).catch(() => undefined);
    }, { windowsPassword: job.windowsPassword, hostManagedBoot: server.provider === "linode" });
    await VpsInstallOrderModel.updateOne({ _id: installOrderId }, { $set: { status: "READY", completedAt: new Date() }, $unset: { sshPasswordEncrypted: "" } });
  } catch (error: unknown) {
    const reason = (error instanceof Error ? error.message : String(error)).replace(/^VPS_PREFLIGHT_FAILED:/, "");
    await VpsInstallOrderModel.updateOne({ _id: installOrderId }, { $set: { status: "FAILED", failureReason: reason.slice(0, 1000) }, $unset: { sshPasswordEncrypted: "" } });
    throw new Error(reason);
  }
}

export function createCloudDeps(bot: Bot<AdminContext>, queues: Record<QueueName, Queue<QueuePayload>>): CloudDeps {
  // A buyer who blocked the bot must never stop provisioning, refunds or deletion.
  const notify: CloudDeps["notify"] = async (telegramId, html, keyboard) => {
    await bot.api.sendMessage(Number(telegramId), html, { parse_mode: "HTML", ...(keyboard ? { reply_markup: keyboard } : {}) })
      .catch((error: unknown) => logger.warn({ telegramId, reason: error instanceof Error ? error.message : "unknown" }, "Cloud notification failed"));
  };
  // Fixed job ids make enqueueing idempotent; finished jobs are removed so the sweep can resume interrupted work.
  const once = (jobId: string) => ({ jobId, attempts: 1, removeOnComplete: true, removeOnFail: true });
  return {
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    createProvider: (name, token) => createProvider(name, token),
    probe: probeServer,
    sshProblem: (ip, password) => testSsh({ host: ip, port: 22, username: "root", password })
      .then(() => null, (error: unknown) => ({ text: error instanceof Error ? error.message : "SSH gagal", noAnswer: error instanceof SshNoAnswerError })),
    installerOnline: (ip) => tcpAnswers(ip, 80),
    installWindows,
    notify,
    showProgress: async (telegramId, messageId, html) => {
      if (messageId) {
        try {
          await bot.api.editMessageText(Number(telegramId), messageId, html, { parse_mode: "HTML" });
          return messageId;
        } catch (error: unknown) {
          if (!(error instanceof GrammyError)) throw error;
          if (error.description.includes("message is not modified")) return messageId;
          if (!/message to edit not found|can't be edited/i.test(error.description)) throw error;
        }
      }
      return (await bot.api.sendMessage(Number(telegramId), html, { parse_mode: "HTML" })).message_id;
    },
    postTestimonial: async (order) => {
      const user = await UserModel.findById(order.userId).select("telegramId firstName username").lean();
      const result = await sendCloudVpsTestimonial(bot, {
        orderNumber: order.orderNumber, spec: formatSpec(order), osName: order.osName + (order.installChrome ? " + Chrome" : ""), region: order.regionName || order.region,
        days: order.days, price: order.price, method: order.paymentMethod === "qris" ? "QRIS OTOMATIS" : "SALDO BOT", buyer: user ?? undefined, date: order.readyAt,
      });
      if (!result.sent) logger.info({ order: order.orderNumber, reason: result.reason }, "Cloud testimonial not sent");
    },
    notifyAdmins: async (html, keyboard) => { for (const id of loadConfig().adminTelegramIds) await notify(id, html, keyboard); },
    enqueueProvision: async (serverId) => { await queues["cloud-provision"].add("provision", { cloudServerId: serverId }, once("cloud-server-" + serverId)); },
    enqueueClaim: async (claimId) => { await queues["cloud-claim"].add("claim", { cloudClaimId: claimId }, once("cloud-claim-" + claimId)); },
  };
}
