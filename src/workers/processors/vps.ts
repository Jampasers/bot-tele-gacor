import { Worker } from "bullmq";
import { Redis } from "ioredis";
import { Bot, InlineKeyboard } from "grammy";
import type { AdminContext } from "../../modules/admin/panel.js";
import { VpsInstallOrderModel } from "../../database/models/index.js";
import { installVps } from "../../vps/installer.js";
import { downloadTelegramPng } from "../../vps/wallpaper.js";
import { sendVpsInstallTestimonial } from "../../services/testimonial-channel.js";
import { createWorker, type QueuePayload } from "../queues/index.js";

function formatTimeline(timeline: Array<{ step: string; durationMs: number }>): string {
  const labels: Record<string, string> = {
    ssh_check: "SSH / Preflight",
    installer_image_check: "Check Windows image from VPS",
    installer_prepare: "Prepare installer",
    reboot: "Reboot ke Windows",
    waiting_boot: "Alpine installer startup",
    image_stream_write: "Download + decompress + write image",
    windows_first_boot: "Windows first boot + RDP bootstrap",
    rdp_port: "RDP port stabilization",
    rdp_auth: "RDP authentication",
    wallpaper: "Apply wallpaper",
    ready: "Finalize",
  };
  return timeline.length
    ? timeline.map((item) => "• " + (labels[item.step] ?? item.step) + ": " + formatInstallDuration(item.durationMs)).join("\n")
    : "• Tidak ada timeline yang tercatat";
}

function formatInstallDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return hours + " jam " + minutes + " menit " + seconds + " detik";
  if (minutes > 0) return minutes + " menit " + seconds + " detik";
  return seconds + " detik";
}

export function startVpsWorker(connection: Redis, bot: Bot<AdminContext>): Worker<QueuePayload> {
  return createWorker({
    name: "vps-install",
    connection,
    concurrency: 1,
    timeoutMs: 3 * 60 * 60_000,
    processor: async (payload) => {
      if (!("vpsInstallOrderId" in payload)) return;
      const orderId = payload.vpsInstallOrderId;
      const order = await VpsInstallOrderModel.findById(orderId).populate("userId", "telegramId firstName username").lean();
      if (!order) return;

      // A worker restart can return a stalled BullMQ job to the queue. Resume only
      // while the install is still in SSH preflight, before any disk-changing command.
      const resumablePreflightSteps = new Set([
        "starting",
        "ssh_check",
        "ssh_tcp",
        "ssh_handshake",
        "ssh_preflight",
      ]);
      const isSafePreflightResume =
        order.status === "INSTALLING" && resumablePreflightSteps.has(order.currentStep);
      if (order.status !== "PAID" && !isSafePreflightResume) return;

      if (order.status === "PAID") {
        await VpsInstallOrderModel.updateOne(
          { _id: orderId, status: "PAID" },
          { $set: { status: "INSTALLING", currentStep: "starting", progress: 1 } },
        );
      }
      const installStartedAt = Date.now();
      let lastProgressNoticeAt = 0;
      let lastProgressNoticeKey = "";
      let telegramProgressQueue: Promise<void> = Promise.resolve();

      try {
        let wallpaperPng: Buffer | undefined;
        let wallpaperPngError: string | undefined;
        if (order.wallpaperFileId) {
          try {
            wallpaperPng = await downloadTelegramPng(order.wallpaperFileId, process.env.BOT_TOKEN ?? "");
          } catch (wallpaperError: unknown) {
            wallpaperPngError = wallpaperError instanceof Error ? wallpaperError.message : String(wallpaperError);
            console.warn("[vps-wallpaper] uploaded PNG could not be downloaded; installation will continue without wallpaper:", wallpaperPngError);
          }
        }

        const timeline: Array<{ step: string; durationMs: number }> = [];
        let activeTimelineStep = "starting";
        let activeTimelineStartedAt = installStartedAt;
        const credentials = await installVps(orderId, async (progress, step, log) => {
          const now = Date.now();
          if (activeTimelineStep !== step) {
            const streamElapsed = step === "windows_first_boot"
              ? Number(log.match(/image_stream_elapsed_seconds=(\d+)/)?.[1])
              : Number.NaN;
            const durationMs = activeTimelineStep === "image_stream_write" && Number.isSafeInteger(streamElapsed) && streamElapsed >= 0
              ? streamElapsed * 1000
              : Math.max(0, now - activeTimelineStartedAt);
            timeline.push({ step: activeTimelineStep, durationMs });
            activeTimelineStep = step;
            activeTimelineStartedAt = now;
          }
          // Do not put Telegram progress behind MongoDB. A stalled Mongo query
          // previously prevented every installer heartbeat from being delivered.
          const user = order.userId as unknown as { telegramId?: string } | undefined;
          // Include the log text in the key. Preflight emits several diagnostic
          // messages at the same 8% / ssh_preflight step; deduplicating only by
          // progress+step hid every hardware-probe stage behind the first notice.
          const progressNoticeKey = progress + ":" + step + ":" + log;
          const isMilestone = [5, 6, 7, 8, 12, 13, 15, 42, 55, 78, 84, 88].includes(progress);
          const shouldNotify = isMilestone && (
            progressNoticeKey !== lastProgressNoticeKey ||
            now - lastProgressNoticeAt >= 60_000
          );
          if (user?.telegramId && shouldNotify) {
            lastProgressNoticeAt = now;
            lastProgressNoticeKey = progressNoticeKey;
            const targetHost = order.sshHost || "unknown";
            const message =
              "🖥️ VPS INSTALL\n\nImage: " + order.imageName +
              "\nTarget: " + targetHost +
              "\nProgress: " + progress + "%" +
              "\nStep: " + step +
              "\n\n" + log;
            telegramProgressQueue = telegramProgressQueue
              .then(async () => {
                await bot.api.sendMessage(Number(user.telegramId), message);
              })
              .catch(() => undefined);
          }

          // Persist progress asynchronously; never let a slow database write
          // block SSH command execution or the next heartbeat.
          void VpsInstallOrderModel.updateOne(
            { _id: orderId },
            { $set: { currentStep: step, progress }, $push: { logs: log } },
          ).catch(() => undefined);
        }, { wallpaperPng, wallpaperPngError });

        await VpsInstallOrderModel.updateOne(
          { _id: orderId },
          { $set: { status: "READY", currentStep: "ready", progress: 100, completedAt: new Date() } },
        );
        const current = await VpsInstallOrderModel.findById(orderId).select("orderNumber userId imageName sshHost price completedAt").populate("userId", "telegramId firstName username").lean();
        if (!current) return;
        const user = current.userId as unknown as { telegramId?: string; firstName?: string; username?: string } | undefined;
        if (user?.telegramId) {
          const credentialsBlock = credentials
            ? `\n\n👤 Username: <code>${credentials.rdpUsername}</code>\n🔑 Password: <code>${credentials.rdpPassword}</code>`
            : "\n\n⚠️ Kredensial RDP tidak tersedia untuk ditampilkan.";
          timeline.push({ step: activeTimelineStep, durationMs: Math.max(0, Date.now() - activeTimelineStartedAt) });
          const duration = formatInstallDuration(Date.now() - installStartedAt);
          const rdpRegion = credentials?.rdpRegion ?? "Unknown (IP geolocation unavailable)";
          await bot.api.sendMessage(
            Number(user.telegramId),
            `✅ VPS READY\n\nImage: ${current.imageName}\nTarget: ${current.sshHost}:3389\nRDP port: OPEN\nRegion VPS/RDP: ${rdpRegion}\nUI Language: English (US)\nKeyboard: US\nDurasi install: ${duration}\nProgress: 100%\n\n🕒 Timeline\n${formatTimeline(timeline)}${credentialsBlock}`,
            { parse_mode: "HTML" },
          ).catch(() => undefined);
        }

        // Public testimonial is sent only after the install has reached READY.
        // Skip it on a resumed/retried worker if it was already posted.
        // The post intentionally excludes the VPS IP, SSH credentials and RDP password.
        if (!current.testimonialSentAt) {
          try {
            const testimonial = await sendVpsInstallTestimonial(bot, {
              orderNumber: current.orderNumber,
              imageName: current.imageName,
              region: credentials?.rdpRegion ?? "Unknown",
              price: current.price,
              buyer: user?.telegramId ? { telegramId: user.telegramId, firstName: user.firstName, username: user.username } : undefined,
              date: current.completedAt,
            });
            if (testimonial.sent) {
              await VpsInstallOrderModel.updateOne(
                { _id: orderId, status: "READY", testimonialSentAt: { $exists: false } },
                {
                  $set: { testimonialSentAt: new Date(), testimonialMessageId: testimonial.messageId },
                  $unset: { testimonialError: "" },
                },
              );
            } else if (testimonial.reason) {
              await VpsInstallOrderModel.updateOne(
                { _id: orderId, status: "READY" },
                { $set: { testimonialError: testimonial.reason.slice(0, 1000) } },
              );
            }
          } catch (testimonialError: unknown) {
            const reason = testimonialError instanceof Error ? testimonialError.message : String(testimonialError);
            console.error("[vps-testimonial] failed:", reason);
            await VpsInstallOrderModel.updateOne(
              { _id: orderId, status: "READY" },
              {
                $set: { testimonialError: reason.slice(0, 1000) },
                $push: { logs: "Testimoni channel gagal dikirim: " + reason.slice(0, 500) },
              },
            );
          }
        }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        const preflightFailed = message.startsWith("VPS_PREFLIGHT_FAILED:");
        const reason = preflightFailed ? message.slice("VPS_PREFLIGHT_FAILED:".length) : message;
        await VpsInstallOrderModel.updateOne(
          { _id: orderId },
          {
            $set: {
              status: preflightFailed ? "PREFLIGHT_FAILED" : "FAILED",
              currentStep: preflightFailed ? "preflight_failed" : "failed",
              failureReason: reason,
            },
            $push: { logs: reason },
          },
        );
        const current = await VpsInstallOrderModel.findById(orderId).select("userId imageName sshHost").populate("userId", "telegramId").lean();
        if (current) {
          const user = current.userId as unknown as { telegramId?: string } | undefined;
          if (user?.telegramId) {
            const keyboard = preflightFailed
              ? new InlineKeyboard()
                  .text("🔄 Coba Lagi / Ganti Kredensial", "vps:retry-creds:" + orderId)
                  .row()
                  .text("🖥️ Ganti VPS", "vps:change-vps:" + orderId)
                  .text("💰 Refund", "vps:refund:" + orderId)
                  .row()
                  .text("❌ Batal", "vps:cancel")
              : undefined;
            await bot.api.sendMessage(
              Number(user.telegramId),
              preflightFailed
                ? `⛔ SSH/PREFLIGHT GAGAL — INSTALASI DIHENTIKAN\n\nImage: ${current.imageName}\nTarget: ${current.sshHost}\nReason: ${reason}\n\nTidak ada perintah reinstall atau penulisan disk yang dijalankan. Job ini berhenti dan tidak akan retry otomatis. Pembayaran tetap ditahan; lu bisa ganti kredensial secara manual atau refund.`
                : `❌ VPS installation gagal.\n\nImage: ${current.imageName}\nTarget: ${current.sshHost}\nReason: ${reason}`,
              keyboard ? { reply_markup: keyboard } : undefined,
            ).catch(() => undefined);
          }
        }
        if (preflightFailed) return;
        throw error;
      }
    },
  });
}
