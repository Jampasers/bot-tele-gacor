import type { Types } from "mongoose";
import { CloudClaimModel, CloudOrderModel, CloudServerModel, type CloudOrderRecord, type CloudServerRecord, type CloudServerStatus } from "../models/Cloud.js";
import { decryptSecret } from "../vps/crypto.js";
import { providerFor, releaseSlot, reserveSlot } from "./credentials.js";
import type { CloudDeps } from "./deps.js";
import { escapeHtml, formatCredentials, formatDate, formatOrderSummary, rupiah } from "./messages.js";
import { createServerRecord, refundCloudOrder, transaction } from "./orders.js";
import { enterStage, logEvent, refreshProgress, stageOfInstallerStep } from "./progress.js";
import { activationDates } from "./rules.js";
import { CloudProviderError, LINUX_OS, WINDOWS_BASE_OS, type CloudServerInfo } from "./types.js";

const MINUTE = 60_000;
/** How long a create with an unknown outcome may still surface at the provider. */
export const CREATE_SETTLE_MS = 10 * MINUTE;
const BOOT_TIMEOUT_MS = 15 * MINUTE;
const SSH_RETRY_MS = 12_000;
/** Some addresses are blocked in Indonesia. With a 7 second timeout per try this is about 2 minutes, enough for a normal boot. */
const MAX_NO_ANSWER = 6;
const MAX_ATTEMPTS = 3;
const RDP_TIMEOUT_MS = 60 * MINUTE;
/**
 * A Windows install restarts the server 3 to 5 times. On Linode every restart from inside the server ends as
 * "off", and Linode's own watchdog only starts it again after about a minute; powering on sooner saves that wait.
 */
const HOST_BOOT_POLL_MS = 5_000;

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : "Kesalahan tidak dikenal").slice(0, 300);

async function move(server: CloudServerRecord, from: CloudServerStatus, patch: Record<string, unknown>): Promise<boolean> {
  return (await CloudServerModel.updateOne({ _id: server._id, status: from }, { $set: patch })).modifiedCount === 1;
}

/** Advances one server until it is ready, failed, or needs a person. Every step resumes from MongoDB after a restart. */
export async function provisionServer(serverId: string, deps: CloudDeps): Promise<void> {
  for (;;) {
    const server = await CloudServerModel.findById(serverId).select("+rootPasswordEncrypted +windowsPasswordEncrypted").lean();
    if (!server || !["QUEUED", "CREATING", "BOOTING", "INSTALLING"].includes(server.status)) return;
    const order = await CloudOrderModel.findById(server.orderId).lean();
    if (!order || order.status !== (server.claimId ? "ACTIVE" : "PAID")) {
      await CloudServerModel.updateOne({ _id: server._id, status: server.status }, { $set: { status: "DELETING" } });
      await refreshProgress(server._id, deps, "cancelled");
      return;
    }
    if (server.status === "QUEUED") await assignAccount(server, deps);
    else if (server.status === "CREATING") await create(server, deps);
    else if (server.status === "BOOTING") await waitForBoot(server, deps);
    else await installWindows(server, order, deps);
  }
}

async function assignAccount(server: CloudServerRecord, deps: CloudDeps): Promise<void> {
  const credential = await reserveSlot(deps, server.provider, server.name, server.triedCredentialIds);
  if (!credential) {
    // The unreachable server this one replaces may hold the only slot. A deletion that already failed is not waited for.
    if (await CloudServerModel.exists({ orderId: server.orderId, status: "DELETING", alertedAt: null })) return deps.sleep(15_000);
    await failServer(server, server.error || "Slot server sedang habis.", deps);
    return;
  }
  const moved = await move(server, "QUEUED", { status: "CREATING", credentialId: credential._id, createRequestedAt: null });
  if (!moved) await releaseSlot(credential._id, server.name);
  else await enterStage(server, "create", deps);
}

async function adopt(server: CloudServerRecord, info: CloudServerInfo, deps: CloudDeps): Promise<void> {
  // The id is stored whatever the current status is, otherwise a cancelled order would leave a billed server behind.
  await CloudServerModel.updateOne({ _id: server._id }, { $set: { providerServerId: info.id, ...(info.ip ? { ip: info.ip } : {}) } });
  await move(server, "CREATING", { status: "BOOTING", bootStartedAt: deps.now() });
  await logEvent(server, `Server dibuat di provider (ID ${info.id})`, deps);
}

async function create(server: CloudServerRecord, deps: CloudDeps): Promise<void> {
  const provider = await providerFor(deps, server.credentialId!);
  if (server.createRequestedAt) {
    const found = await provider.findServerByName(server.name).catch(() => null);
    if (found) return adopt(server, found, deps);
    if (deps.now().getTime() - server.createRequestedAt.getTime() < CREATE_SETTLE_MS) return deps.sleep(15_000);
    return sendToReview(server, "Hasil pembuatan server tidak bisa dipastikan.", deps);
  }
  // Intent is persisted first; from here a second create is only possible after a definite rejection.
  const claimed = await CloudServerModel.updateOne({ _id: server._id, status: "CREATING", createRequestedAt: null }, { $set: { createRequestedAt: deps.now() } });
  if (claimed.modifiedCount !== 1) return;
  const osKey = server.osFamily === "windows" ? WINDOWS_BASE_OS : server.osKey;
  const image = LINUX_OS.find((item) => item.key === osKey)?.images[server.provider];
  try {
    if (!image) throw new CloudProviderError("validation");
    const info = await provider.createServer({
      name: server.name, region: server.region, size: server.size, image, rootPassword: decryptSecret(server.rootPasswordEncrypted!),
    });
    await adopt(server, info, deps);
  } catch (error: unknown) {
    if (!(error instanceof CloudProviderError)) throw error;
    await logEvent(server, "Provider menolak atau tidak menjawab: " + error.message, deps);
    if (error.uncertain) return;
    await releaseSlot(server.credentialId!, server.name);
    await CloudServerModel.updateOne({ _id: server._id, status: "CREATING" }, {
      $set: { status: "QUEUED", createRequestedAt: null, credentialId: null, error: error.message },
      $addToSet: { triedCredentialIds: server.credentialId },
    });
  }
}

async function waitForBoot(server: CloudServerRecord, deps: CloudDeps): Promise<void> {
  if (deps.now().getTime() - (server.bootStartedAt ?? deps.now()).getTime() > BOOT_TIMEOUT_MS) {
    const problem = server.events?.at(-1)?.text;
    return failServer(server, "Server tidak siap dalam 15 menit" + ((server.attempt ?? 1) > 1 ? ` (sudah ${server.attempt} server dicoba).` : ".") + (problem ? ` Terakhir: ${problem}` : ""), deps);
  }
  const provider = await providerFor(deps, server.credentialId!);
  let info: CloudServerInfo | null;
  try {
    info = await provider.getServer(server.providerServerId!);
  } catch (error: unknown) {
    await logEvent(server, "Gagal cek status ke provider: " + reasonOf(error), deps);
    return deps.sleep(10_000);
  }
  if (!info) return failServer(server, "Server hilang dari provider saat disiapkan.", deps);
  if (info.status !== "running" || !info.ip) {
    await enterStage(server, "boot", deps);
    return deps.sleep(10_000);
  }
  // Stored before the login works, so the admin can see which address is not answering.
  if (server.ip !== info.ip) await CloudServerModel.updateOne({ _id: server._id }, { $set: { ip: info.ip } });
  await enterStage(server, "network", deps);
  const problem = await deps.sshProblem(info.ip, decryptSecret(server.rootPasswordEncrypted!));
  if (problem) {
    await logEvent(server, problem.text, deps);
    const noAnswerCount = problem.noAnswer ? (server.noAnswerCount ?? 0) + 1 : 0;
    await CloudServerModel.updateOne({ _id: server._id }, { $set: { noAnswerCount } });
    // "closed" also proves the bot itself is online; without that a new server would not help.
    if (noAnswerCount >= MAX_NO_ANSWER && (server.attempt ?? 1) < MAX_ATTEMPTS && (await deps.probe(info.ip, "linux")) === "closed") {
      return replaceUnreachable({ ...server, ip: info.ip }, problem.text, deps);
    }
    return deps.sleep(SSH_RETRY_MS);
  }
  if (server.osFamily === "windows") await move(server, "BOOTING", { status: "INSTALLING", ip: info.ip });
  else await activate({ ...server, ip: info.ip }, "BOOTING", deps);
}

/**
 * Swaps an unreachable server for a new one under the same order. The sweep deletes the old one within a minute;
 * creating first makes it unlikely that the provider hands out the same address again.
 */
async function replaceUnreachable(server: CloudServerRecord, problem: string, deps: CloudDeps): Promise<void> {
  // Finish pending updates first, so the old server cannot overwrite the message the new one takes over.
  await refreshProgress(server._id, deps);
  const attempt = (server.attempt ?? 1) + 1;
  const next = await transaction(async (session): Promise<CloudServerRecord | null> => {
    // A refund or expiry writes to the same server record, so only one of the two can win.
    const old = await CloudServerModel.findOneAndUpdate({ _id: server._id, status: "BOOTING" }, { $set: { status: "DELETING", error: "Tidak bisa dijangkau" } }, { new: true, session }).lean();
    const order = old && await CloudOrderModel.findById(server.orderId).session(session).lean();
    if (!old || !order) return null;
    const last = await CloudServerModel.findOne({ orderId: order._id }).sort({ sequence: -1 }).select("sequence").session(session).lean();
    const created = await createServerRecord(order, last!.sequence + 1, session, server, server.claimId ?? undefined);
    await CloudServerModel.updateOne({ _id: created._id }, { $set: { attempt, progressMessageId: old.progressMessageId ?? null } }, { session });
    if (server.claimId) await CloudClaimModel.updateOne({ _id: server.claimId }, { $set: { newServerId: created._id } }, { session });
    return created;
  });
  if (!next) return;
  await logEvent(next, `Percobaan ke-${attempt}: ${server.name} (${server.ip}) tidak bisa dijangkau dan dihapus. ${problem}`, deps);
  await deps.enqueueProvision(String(next._id));
}

/**
 * Linode keeps booting the old Linux kernel after Windows is on the disk unless its boot setting changes.
 * The change waits for the installer to be up, because the installer itself still needs the old setting.
 */
export async function followHostBoot(server: CloudServerRecord, deps: CloudDeps): Promise<void> {
  try {
    const provider = await providerFor(deps, server.credentialId!);
    if (!provider.useDiskBoot) return;
    const current = await CloudServerModel.findById(server._id).select("diskBootAt rebootedAt status").lean();
    if (!current?.rebootedAt || current.status !== "INSTALLING") return;
    if (!current.diskBootAt && await deps.installerOnline(server.ip!)) {
      await provider.useDiskBoot(server.providerServerId!);
      await CloudServerModel.updateOne({ _id: server._id }, { $set: { diskBootAt: deps.now() } });
    }
    // The installer powers off when done. Linode's watchdog usually restarts it; this covers the case where it does not.
    if ((await provider.getServer(server.providerServerId!))?.status === "off") await provider.powerOn(server.providerServerId!);
  } catch (error: unknown) {
    // Every step is safe to repeat on the next round.
    if (!(error instanceof CloudProviderError)) throw error;
  }
}

async function installWindows(server: CloudServerRecord, order: CloudOrderRecord, deps: CloudDeps): Promise<void> {
  if (!server.rebootedAt) {
    let finished = false;
    const follow = async (): Promise<void> => {
      while (!finished) {
        await followHostBoot(server, deps).catch(() => undefined);
        await deps.sleep(HOST_BOOT_POLL_MS);
      }
    };
    if (server.provider === "linode") void follow();
    await enterStage(server, "prepare", deps);
    const heartbeat = setInterval(() => void refreshProgress(server._id, deps), 30_000);
    // Steps are saved in the order the installer reports them.
    let steps = Promise.resolve();
    let lastStage: string | null = null;
    try {
      await deps.installWindows({
        server, order, ip: server.ip!, rootPassword: decryptSecret(server.rootPasswordEncrypted!), windowsPassword: decryptSecret(server.windowsPasswordEncrypted!),
        onReboot: async () => { await CloudServerModel.updateOne({ _id: server._id }, { $set: { rebootedAt: deps.now() } }); },
        onStep: (step) => {
          const stage = stageOfInstallerStep(step);
          if (!stage || stage === lastStage) return;
          lastStage = stage;
          steps = steps.then(() => enterStage(server, stage, deps)).catch(() => undefined);
        },
      });
      // Guarantees progress even if the installer finished without reporting its reboot.
      await CloudServerModel.updateOne({ _id: server._id, rebootedAt: null }, { $set: { rebootedAt: deps.now() } });
    } catch (error: unknown) {
      await failServer(server, "Instalasi Windows gagal: " + reasonOf(error), deps);
    } finally {
      finished = true;
      clearInterval(heartbeat);
      await steps;
    }
    return;
  }
  await followHostBoot(server, deps);
  if ((await deps.probe(server.ip!, "windows")) === "open") return activate(server, "INSTALLING", deps);
  if (deps.now().getTime() - server.rebootedAt.getTime() > RDP_TIMEOUT_MS) return failServer(server, "RDP tidak aktif dalam 60 menit setelah instalasi.", deps);
  void refreshProgress(server._id, deps);
  await deps.sleep(20_000);
}

async function activate(server: CloudServerRecord, from: CloudServerStatus, deps: CloudDeps): Promise<void> {
  const readyAt = deps.now();
  const order = await transaction(async (session): Promise<CloudOrderRecord | null> => {
    const ready = await CloudServerModel.updateOne({ _id: server._id, status: from }, { $set: { status: "READY", ip: server.ip, readyAt, error: "" } }, { session });
    if (ready.modifiedCount !== 1) return null;
    if (!server.claimId) {
      const paid = await CloudOrderModel.findById(server.orderId).session(session).lean();
      if (!paid) return null;
      return CloudOrderModel.findOneAndUpdate(
        { _id: server.orderId, status: "PAID" },
        { $set: { status: "ACTIVE", currentServerId: server._id, readyAt, ...activationDates(readyAt, paid.days, paid.warrantyDays) } },
        { new: true, session },
      ).lean();
    }
    // A replacement keeps the original expiry and warranty dates on purpose.
    const replaced = await CloudOrderModel.findOneAndUpdate(
      { _id: server.orderId, status: "ACTIVE" },
      { $set: { currentServerId: server._id, region: server.region, regionName: server.regionName, osKey: server.osKey, osName: server.osName, imageId: server.imageId ?? null, installChrome: server.installChrome === true }, $inc: { replacements: 1 } },
      { new: true, session },
    ).lean();
    if (!replaced) return null;
    await CloudServerModel.updateMany({ orderId: server.orderId, _id: { $ne: server._id }, status: { $ne: "DELETED" } }, { $set: { status: "DELETING" } }, { session });
    await CloudClaimModel.updateOne({ _id: server.claimId }, { $set: { status: "REPLACED" }, $unset: { open: "" } }, { session });
    return replaced;
  });
  if (!order) {
    // The order ended while this server was being prepared.
    await CloudServerModel.updateOne({ _id: server._id, status: { $in: [from, "READY"] } }, { $set: { status: "DELETING" } });
    await refreshProgress(server._id, deps, "cancelled");
    return;
  }
  await logEvent(server, "Siap dipakai", deps);
  await refreshProgress(server._id, deps, "done");
  await deps.notify(order.telegramId, [
    server.claimId ? "✅ <b>VPS PENGGANTI SIAP</b>" : "✅ <b>VPS SIAP DIPAKAI</b>", "", formatOrderSummary(order), "", formatCredentials(server), "",
    `📅 Berakhir: <b>${formatDate(order.expiresAt!)}</b>`,
    order.warrantyUntil ? `🛡️ Garansi sampai: ${formatDate(order.warrantyUntil)}` : "🛡️ Tanpa garansi",
    "", "⚠️ Server dan semua datanya dihapus permanen saat masa aktif habis.",
  ].join("\n"));
  // Activation happens once per purchase, so this cannot post twice. A warranty replacement is not a new sale.
  if (!server.claimId) await deps.postTestimonial(order).catch((error: unknown) => logEvent(server, "Testimoni gagal dikirim: " + reasonOf(error), deps));
}

/** A definite failure: the buyer gets the money back, or the warranty claim goes to the admin. */
async function failServer(server: CloudServerRecord, reason: string, deps: CloudDeps): Promise<void> {
  await logEvent(server, "GAGAL: " + reason, deps);
  if (!server.claimId) {
    const order = await refundCloudOrder(server.orderId, reason);
    await refreshProgress(server._id, deps, order ? "failed" : "cancelled");
    if (!order) return;
    await CloudServerModel.updateOne({ _id: server._id }, { $set: { error: reason } });
    await deps.notify(order.telegramId, `❌ <b>VPS gagal dibuat</b>\n\n🧾 Order: <code>${order.orderNumber}</code>\n${rupiah(order.price)} sudah dikembalikan ke saldo bot kamu.`);
    await deps.notifyAdmins(`⚠️ Order cloud <code>${order.orderNumber}</code> gagal dan direfund ${rupiah(order.price)}.\nAlasan: ${escapeHtml(reason)}`);
    return;
  }
  if ((await CloudServerModel.updateOne({ _id: server._id, status: server.status }, { $set: { status: "DELETING", error: reason } })).modifiedCount !== 1) return;
  await refreshProgress(server._id, deps, "failed");
  const claim = await CloudClaimModel.findOneAndUpdate({ _id: server.claimId, open: true }, { $set: { status: "NEEDS_ADMIN", note: "VPS pengganti gagal: " + reason } }, { new: true }).lean();
  if (!claim) return;
  await deps.notify(claim.telegramId, "⚠️ VPS pengganti belum berhasil dibuat. Klaim kamu tetap terbuka dan sudah diteruskan ke admin.");
  await deps.notifyAdmins(`⚠️ VPS pengganti <code>${server.name}</code> gagal dibuat.\nAlasan: ${escapeHtml(reason)}\nCek menu Cloud VPS → Klaim Garansi.`);
}

async function sendToReview(server: CloudServerRecord, reason: string, deps: CloudDeps): Promise<void> {
  if (!(await move(server, server.status, { status: "REVIEW", error: reason }))) return;
  await logEvent(server, "Perlu dicek admin: " + reason, deps);
  await refreshProgress(server._id, deps, "review");
  if (!server.claimId) await CloudOrderModel.updateOne({ _id: server.orderId, status: "PAID" }, { $set: { status: "REVIEW", failureReason: reason } });
  await deps.notifyAdmins(`⚠️ Server <code>${server.name}</code> perlu dicek.\n${reason}\nBuka Cloud VPS → Pesanan untuk coba lagi atau refund.`);
}

/** Admin retry. Looks for the server first, so it never creates a second one next to it. */
export async function retryReviewedServer(serverId: string | Types.ObjectId, deps: CloudDeps): Promise<boolean> {
  const server = await CloudServerModel.findOne({ _id: serverId, status: "REVIEW" }).lean();
  if (!server?.credentialId) return false;
  const found = server.providerServerId ? null : await (await providerFor(deps, server.credentialId)).findServerByName(server.name);
  const adopted = server.providerServerId ?? found?.id;
  if (!server.claimId) await CloudOrderModel.updateOne({ _id: server.orderId, status: "REVIEW" }, { $set: { status: "PAID" } });
  const moved = await move(server, "REVIEW", adopted
    ? { status: "BOOTING", providerServerId: adopted, bootStartedAt: deps.now(), error: "" }
    : { status: "CREATING", createRequestedAt: null, error: "" });
  if (moved) await deps.enqueueProvision(String(server._id));
  return moved;
}

export interface AdminRebootResult {
  server: CloudServerRecord;
  action: "reboot" | "power_on";
}

/** Admin restart for an existing purchased VPS. Verifies provider identity before rebooting or powering on. */
export async function rebootCloudServer(serverId: string | Types.ObjectId, deps: CloudDeps): Promise<AdminRebootResult> {
  const server = await CloudServerModel.findOne({ _id: serverId, status: { $in: ["READY", "REVIEW"] } }).lean();
  if (!server?.credentialId || !server.providerServerId) throw new Error("Server belum siap atau data provider tidak lengkap.");
  const order = await CloudOrderModel.findById(server.orderId).select("status").lean();
  if (!order || !["ACTIVE", "REVIEW", "PAID"].includes(order.status)) throw new Error("Pesanan sudah tidak aktif.");
  const provider = await providerFor(deps, server.credentialId);
  const remote = await provider.getServer(server.providerServerId);
  if (!remote) throw new CloudProviderError("not_found");
  if (remote.name !== server.name) throw new Error("Nama server di provider berbeda, restart dibatalkan demi keamanan.");
  const action: "reboot" | "power_on" = remote.status === "off" ? "power_on" : "reboot";
  if (action === "power_on") await provider.powerOn(server.providerServerId);
  else await provider.reboot(server.providerServerId);
  await CloudServerModel.updateOne({ _id: server._id }, { $set: { rebootedAt: deps.now() } });
  await logEvent(server, action === "power_on" ? "Dinyalakan oleh admin" : "Direstart oleh admin", deps);
  return { server, action };
}

