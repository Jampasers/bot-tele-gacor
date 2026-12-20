import { Worker } from "bullmq";
import { Redis } from "ioredis";
import { Bot, InlineKeyboard } from "grammy";
import type { AdminContext } from "../../modules/admin/panel.js";
import { VpsInstallOrderModel } from "../../database/models/index.js";
import { encryptSecret } from "../../vps/crypto.js";
import { DigitalOceanClient } from "../../vps/digitalOcean.js";
import { provisionDoDroplet } from "../../vps/doProvisioner.js";
import { doTokenVault } from "../../vps/doTokenVault.js";
import { installVps } from "../../vps/installer.js";
import { formatInstallDuration, recordImageInstallDuration } from "../../vps/installStats.js";
import { refundVpsBalance } from "../../vps/wallet.js";
import { sendVpsInstallTestimonial } from "../../services/testimonial-channel.js";
import { createWorker, type QueuePayload } from "../queues/index.js";

function formatTimeline(timeline: Array<{ step: string; durationMs: number }>): string {
  const labels: Record<string, string> = {
    do_provision: "Create Droplet DO + Cek IP Indonesia",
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

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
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

      const isDigitalOcean = order.provisionMode === "DIGITALOCEAN";
      const owner = order.userId as unknown as { telegramId?: string; firstName?: string; username?: string } | undefined;
      const telegramId = owner?.telegramId ?? "";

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
        !isDigitalOcean &&
        order.status === "INSTALLING" &&
        resumablePreflightSteps.has(order.currentStep);
      if (order.status !== "PAID" && !isSafePreflightResume) return;

      const installStartedAt = Date.now();
      const timeline: Array<{ step: string; durationMs: number }> = [];

      // DigitalOcean provisioning state (kept in closure for cleanup/destroy on failure)
      let doClient: DigitalOceanClient | null = null;
      let activeDropletId: number | null = order.doDropletId ?? null;

      try {
        if (isDigitalOcean) {
          const tokenEntry = telegramId ? doTokenVault.get(telegramId, orderId) : undefined;
          if (!tokenEntry) {
            await VpsInstallOrderModel.updateOne(
              { _id: orderId, status: "PAID" },
              {
                $set: {
                  status: "NEEDS_DO_TOKEN",
                  currentStep: "needs_do_token",
                  progress: 0,
                  failureReason: "Token DigitalOcean sementara tidak tersedia di memori.",
                },
              },
            );
            if (telegramId) {
              await bot.api.sendMessage(
                Number(telegramId),
                `🔑 <b>TOKEN DIGITALOCEAN DIPERLUKAN</b>\n\n` +
                `🧾 Order: <code>${order.orderNumber}</code>\n` +
                `Token sementara di memori sudah habis atau bot baru restart. Kirim ulang token DigitalOcean akun yang sama untuk melanjutkan, atau refund ke saldo.`,
                {
                  parse_mode: "HTML",
                  reply_markup: new InlineKeyboard()
                    .text("🔑 Kirim Ulang Token DO", "vps:do:retry-token:" + orderId)
                    .row()
                    .text("💰 Refund ke Saldo", "vps:refund:" + orderId),
                },
              ).catch(() => undefined);
            }
            return;
          }

          await VpsInstallOrderModel.updateOne(
            { _id: orderId, status: "PAID" },
            { $set: { status: "PROVISIONING_DO", currentStep: "do_provision", progress: 2 } },
          );

          doClient = new DigitalOceanClient(tokenEntry.token);
          const doProvisionStartedAt = Date.now();
          const maxRetries = Number(process.env.DO_MAX_BLOCKED_IP_RETRIES ?? 5);

          const provisioned = await provisionDoDroplet(
            doClient,
            {
              orderNumber: order.orderNumber,
              region: order.doRegion ?? "",
              size: order.doSize ?? "",
              imageSlug: order.doImageSlug ?? "ubuntu-24-04-x64",
              maxBlockedIpRetries: Number.isSafeInteger(maxRetries) && maxRetries >= 1 ? maxRetries : 5,
            },
            {
              onProgress: async (msg) => {
                if (telegramId) {
                  await bot.api.sendMessage(Number(telegramId), msg).catch(() => undefined);
                }
                void VpsInstallOrderModel.updateOne(
                  { _id: orderId },
                  { $push: { logs: msg } },
                ).catch(() => undefined);
              },
              onDropletCreated: async ({ id, name }) => {
                activeDropletId = id;
                await VpsInstallOrderModel.updateOne(
                  { _id: orderId },
                  { $set: { doDropletId: id, doDropletName: name } },
                ).catch(() => undefined);
              },
              onDropletDestroyed: async (destroyedId) => {
                if (activeDropletId === destroyedId) activeDropletId = null;
                await VpsInstallOrderModel.updateOne(
                  { _id: orderId },
                  { $addToSet: { doDeletedDropletIds: destroyedId } },
                ).catch(() => undefined);
              },
            },
          );

          activeDropletId = provisioned.dropletId;
          timeline.push({ step: "do_provision", durationMs: Math.max(0, Date.now() - doProvisionStartedAt) });

          // Linux DO order: droplet is ready, send IP + root password directly!
          if (order.osFamily === "linux") {
            const elapsedMs = Math.max(0, Date.now() - installStartedAt);
            if (telegramId) doTokenVault.delete(telegramId, orderId);
            await VpsInstallOrderModel.updateOne(
              { _id: orderId },
              {
                $set: {
                  sshHost: provisioned.publicIp,
                  sshPort: 22,
                  sshUsername: "root",
                  doDropletId: provisioned.dropletId,
                  doDropletName: provisioned.dropletName,
                  status: "READY",
                  currentStep: "ready",
                  progress: 100,
                  completedAt: new Date(),
                },
              },
            );

            if (telegramId) {
              const duration = formatInstallDuration(elapsedMs);
              await bot.api.sendMessage(
                Number(telegramId),
                `✅ <b>VPS LINUX DIGITALOCEAN READY</b>\n` +
                `━━━━━━━━━━━━━━━━━━━━\n\n` +
                `🧾 Order: <code>${order.orderNumber}</code>\n` +
                `🐧 OS: <b>${escapeHtml(order.imageName)}</b>\n` +
                `🌍 Region: <b>${escapeHtml(order.doRegionName ?? order.doRegion ?? "-")}</b>\n` +
                `⚙️ Spek: <b>${escapeHtml(order.doSizeLabel ?? order.doSize ?? "-")}</b>\n` +
                `🆔 Droplet ID: <code>${provisioned.dropletId}</code>\n` +
                `⏱️ Durasi: ${duration}\n\n` +
                `🔐 <b>AKSES SSH</b>\n` +
                `🌐 IP: <code>${provisioned.publicIp}</code>\n` +
                `🔌 Port: <code>22</code>\n` +
                `👤 Username: <code>root</code>\n` +
                `🔑 Password: <code>${escapeHtml(provisioned.rootPassword)}</code>\n\n` +
                `💻 Login: <code>ssh root@${provisioned.publicIp}</code>`,
                { parse_mode: "HTML" },
              ).catch(() => undefined);
            }

            if (!order.testimonialSentAt) {
              try {
                const testimonial = await sendVpsInstallTestimonial(bot, {
                  orderNumber: order.orderNumber,
                  imageName: order.imageName,
                  region: order.doRegionName ?? order.doRegion ?? "DigitalOcean",
                  price: order.price,
                  buyer: owner?.telegramId
                    ? { telegramId: owner.telegramId, firstName: owner.firstName, username: owner.username }
                    : undefined,
                  date: new Date(),
                });
                if (testimonial.sent) {
                  await VpsInstallOrderModel.updateOne(
                    { _id: orderId, status: "READY", testimonialSentAt: { $exists: false } },
                    { $set: { testimonialSentAt: new Date(), testimonialMessageId: testimonial.messageId }, $unset: { testimonialError: "" } },
                  );
                }
              } catch {
                // Best-effort testimonial
              }
            }
            return;
          }

          // Windows DO order: save SSH credentials of the fresh Ubuntu droplet and continue into installVps!
          await VpsInstallOrderModel.updateOne(
            { _id: orderId },
            {
              $set: {
                sshHost: provisioned.publicIp,
                sshPort: 22,
                sshUsername: "root",
                sshPasswordEncrypted: encryptSecret(provisioned.rootPassword),
                doDropletId: provisioned.dropletId,
                doDropletName: provisioned.dropletName,
                status: "INSTALLING",
                currentStep: "starting",
                progress: 4,
              },
            },
          );
          order.sshHost = provisioned.publicIp;
          if (telegramId) {
            await bot.api.sendMessage(
              Number(telegramId),
              `✅ Droplet Ubuntu aktif & IP aman (${provisioned.publicIp}).\n🚀 Melanjutkan instalasi <b>${escapeHtml(order.imageName)}</b>...`,
              { parse_mode: "HTML" },
            ).catch(() => undefined);
          }
        } else if (order.status === "PAID") {
          await VpsInstallOrderModel.updateOne(
            { _id: orderId, status: "PAID" },
            { $set: { status: "INSTALLING", currentStep: "starting", progress: 1 } },
          );
        }

        let lastProgressNoticeAt = 0;
        let lastProgressNoticeKey = "";
        let telegramProgressQueue: Promise<void> = Promise.resolve();

        let activeTimelineStep = "starting";
        let activeTimelineStartedAt = Date.now();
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
          const user = order.userId as unknown as { telegramId?: string } | undefined;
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

          void VpsInstallOrderModel.updateOne(
            { _id: orderId },
            { $set: { currentStep: step, progress }, $push: { logs: log } },
          ).catch(() => undefined);
        });

        if (isDigitalOcean && telegramId) {
          doTokenVault.delete(telegramId, orderId);
        }

        const elapsedInstallMs = Math.max(0, Date.now() - installStartedAt);
        await VpsInstallOrderModel.updateOne(
          { _id: orderId },
          { $set: { status: "READY", currentStep: "ready", progress: 100, completedAt: new Date() } },
        );
        if (order.imageId) {
          await recordImageInstallDuration(order.imageId, elapsedInstallMs).catch((statsError: unknown) => {
            console.error("[vps-stats] failed to record average install duration:", statsError);
          });
        }
        const current = await VpsInstallOrderModel.findById(orderId)
          .select("orderNumber userId imageName sshHost price completedAt testimonialSentAt")
          .populate("userId", "telegramId firstName username")
          .lean();
        if (!current) return;
        const user = current.userId as unknown as { telegramId?: string; firstName?: string; username?: string } | undefined;
        if (user?.telegramId) {
          const credentialsBlock = credentials
            ? `\n\n👤 Username: <code>${credentials.rdpUsername}</code>\n🔑 Password: <code>${credentials.rdpPassword}</code>`
            : "\n\n⚠️ Kredensial RDP tidak tersedia untuk ditampilkan.";
          timeline.push({ step: activeTimelineStep, durationMs: Math.max(0, Date.now() - activeTimelineStartedAt) });
          const duration = formatInstallDuration(elapsedInstallMs);
          const rdpRegion = credentials?.rdpRegion ?? (order.doRegionName ?? "Unknown (IP geolocation unavailable)");
          await bot.api.sendMessage(
            Number(user.telegramId),
            `✅ VPS READY\n\nImage: ${current.imageName}\nTarget: ${current.sshHost}:3389\nRDP port: OPEN\nRegion VPS/RDP: ${rdpRegion}\nUI Language: English (US)\nKeyboard: US\nDurasi install: ${duration}\nProgress: 100%\n\n🕒 Timeline\n${formatTimeline(timeline)}${credentialsBlock}`,
            { parse_mode: "HTML" },
          ).catch(() => undefined);
        }

        if (!current.testimonialSentAt) {
          try {
            const testimonial = await sendVpsInstallTestimonial(bot, {
              orderNumber: current.orderNumber,
              imageName: current.imageName,
              region: credentials?.rdpRegion ?? order.doRegionName ?? "Unknown",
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

        // DigitalOcean failure policy: destroy droplet (if created) + refund to bot balance + wipe token!
        if (isDigitalOcean) {
          let dropletDestroyed = false;
          if (activeDropletId && doClient) {
            dropletDestroyed = await doClient.deleteDropletSafe(activeDropletId);
            if (dropletDestroyed) {
              await VpsInstallOrderModel.updateOne(
                { _id: orderId },
                { $addToSet: { doDeletedDropletIds: activeDropletId } },
              ).catch(() => undefined);
            }
          }
          if (telegramId) {
            doTokenVault.delete(telegramId, orderId);
          }

          let refunded = false;
          if (order.price > 0 && telegramId) {
            refunded = await refundVpsBalance(telegramId, order.price, order.orderNumber + ":do-failed-refund").catch(() => false);
          }

          await VpsInstallOrderModel.updateOne(
            { _id: orderId },
            {
              $set: {
                status: refunded ? "REFUNDED" : "FAILED",
                currentStep: refunded ? "refunded" : "failed",
                failureReason: reason,
              },
              $push: { logs: reason },
            },
          );

          if (telegramId) {
            const destroyLine = activeDropletId
              ? dropletDestroyed
                ? "\n🗑️ Droplet DigitalOcean yang sempat dibuat sudah di-destroy otomatis."
                : `\n⚠️ Droplet ID <code>${activeDropletId}</code> gagal di-destroy otomatis, silakan cek dashboard DigitalOcean Anda.`
              : "";
            const refundLine = refunded
              ? `\n💰 Saldo sebesar <b>Rp${order.price.toLocaleString("id-ID")}</b> sudah dikembalikan ke saldo bot Anda.`
              : order.price <= 0
                ? "\n🎁 Order free akses dibatalkan (tidak ada saldo yang dipotong)."
                : "";
            await bot.api.sendMessage(
              Number(telegramId),
              `❌ <b>CREATE / INSTALL VPS DIGITALOCEAN GAGAL</b>\n\n` +
              `🧾 Order: <code>${order.orderNumber}</code>\n` +
              `🪟/🐧 OS: <b>${escapeHtml(order.imageName)}</b>\n` +
              `📌 Alasan: ${escapeHtml(reason)}` +
              destroyLine +
              refundLine,
              { parse_mode: "HTML" },
            ).catch(() => undefined);
          }
          return;
        }

        // Manual SSH VPS failure handling (unchanged)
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
