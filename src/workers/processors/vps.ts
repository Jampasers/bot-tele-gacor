import { Worker } from "bullmq";
import { Redis } from "ioredis";
import { Bot } from "grammy";
import { VpsInstallOrderModel } from "../../database/models/index.js";
import { installVps } from "../../modules/vps/installer.js";
import { createWorker, type QueuePayload } from "../queues/index.js";

export function startVpsWorker(connection: Redis, bot: Bot): Worker<QueuePayload> {
  return createWorker({
    name: "vps-install",
    connection,
    concurrency: 1,
    processor: async (payload) => {
      if (!("vpsInstallOrderId" in payload)) return;
      const orderId = payload.vpsInstallOrderId;
      const order = await VpsInstallOrderModel.findById(orderId).lean();
      if (!order || order.status !== "PAID") return;

      await VpsInstallOrderModel.updateOne({ _id: orderId, status: "PAID" }, { $set: { status: "INSTALLING", currentStep: "starting", progress: 1 } });

      try {
        await installVps(orderId, async (progress, step, log) => {
          await VpsInstallOrderModel.updateOne(
            { _id: orderId },
            { $set: { currentStep: step, progress }, $push: { logs: log } },
          );
          const current = await VpsInstallOrderModel.findById(orderId).select("userId imageName sshHost progress currentStep").populate("userId", "telegramId").lean();
          const user = current?.userId as unknown as { telegramId?: string } | undefined;
          if (user?.telegramId && (progress === 5 || progress === 42 || progress === 55 || progress === 78 || progress === 84 || progress === 88)) {
            await bot.api.sendMessage(Number(user.telegramId), `🖥️ VPS INSTALL\n\nImage: ${current.imageName}\nTarget: ${current.sshHost}\nProgress: ${progress}%\nStep: ${step}\n\n${log}`).catch(() => undefined);
          }
        });

        await VpsInstallOrderModel.updateOne(
          { _id: orderId },
          { $set: { status: "WAITING_BOOT", currentStep: "waiting_rdp", progress: 90 } },
        );
        const current = await VpsInstallOrderModel.findById(orderId).select("userId imageName sshHost").populate("userId", "telegramId").lean();
        const user = current?.userId as unknown as { telegramId?: string } | undefined;
        if (user?.telegramId) {
          await bot.api.sendMessage(Number(user.telegramId), `⏳ Windows image sudah ditulis. VPS sedang reboot dan menunggu Windows/RDP aktif.\n\nImage: ${current.imageName}\nTarget: ${current.sshHost}:3389`).catch(() => undefined);
        }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        await VpsInstallOrderModel.updateOne({ _id: orderId }, { $set: { status: "FAILED", currentStep: "failed", failureReason: message }, $push: { logs: message } });
        const current = await VpsInstallOrderModel.findById(orderId).select("userId imageName sshHost").populate("userId", "telegramId").lean();
        const user = current?.userId as unknown as { telegramId?: string } | undefined;
        if (user?.telegramId) {
          await bot.api.sendMessage(Number(user.telegramId), `❌ VPS installation gagal.\n\nImage: ${current.imageName}\nTarget: ${current.sshHost}\nReason: ${message}`).catch(() => undefined);
        }
        throw error;
      }
    },
  });
}
