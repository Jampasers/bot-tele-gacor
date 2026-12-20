import { CloudClaimModel, CloudOrderModel, CloudServerModel, type CloudServerRecord } from "../models/Cloud.js";
import { providerFor, releaseSlot } from "./credentials.js";
import type { CloudDeps } from "./deps.js";
import { formatDate } from "./messages.js";
import { transaction } from "./orders.js";
import { CREATE_SETTLE_MS } from "./provision.js";
import { dueReminder } from "./rules.js";

const REMINDER_TEXT = { "3d": "kurang dari 3 hari", "1d": "kurang dari 1 hari", "3h": "kurang dari 3 jam" } as const;

async function finishDeletion(server: CloudServerRecord): Promise<void> {
  await CloudServerModel.updateOne({ _id: server._id }, {
    $set: { status: "DELETED", error: "" }, $unset: { rootPasswordEncrypted: "", windowsPasswordEncrypted: "" },
  });
  if (server.credentialId) await releaseSlot(server.credentialId, server.name);
}

/** Deletes only when id, account and name all match the record. Returns true once the server is confirmed gone. */
export async function destroyServer(serverId: string, deps: CloudDeps): Promise<boolean> {
  const server = await CloudServerModel.findOne({ _id: serverId, status: "DELETING" }).lean();
  if (!server) return false;
  try {
    if (!server.credentialId) {
      await finishDeletion(server);
      return true;
    }
    const provider = await providerFor(deps, server.credentialId);
    let remoteId = server.providerServerId ?? null;
    if (!remoteId && server.createRequestedAt) {
      remoteId = (await provider.findServerByName(server.name))?.id ?? null;
      // A create that was just sent may still appear; deciding now could leave a billed server behind.
      if (!remoteId && deps.now().getTime() - server.createRequestedAt.getTime() < CREATE_SETTLE_MS) return false;
    }
    if (remoteId) {
      const remote = await provider.getServer(remoteId);
      if (remote && remote.name !== server.name) {
        await CloudServerModel.updateOne({ _id: server._id }, { $set: { status: "REVIEW", error: "Nama server di provider berbeda." } });
        await deps.notifyAdmins(`🛑 Server ID ${remoteId} tidak dihapus karena namanya bukan <code>${server.name}</code>. Cek manual di provider.`);
        return false;
      }
      if (remote) await provider.deleteServer(remoteId);
    }
    await finishDeletion(server);
    return true;
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : "Kesalahan tidak dikenal";
    const first = await CloudServerModel.findOneAndUpdate({ _id: server._id, alertedAt: null }, { $set: { alertedAt: deps.now(), error: reason } });
    if (first) await deps.notifyAdmins(`⚠️ Server <code>${server.name}</code> belum bisa dihapus dan masih bisa ditagih.\n${reason}\nBot akan terus mencoba.`);
    return false;
  }
}

/** For a server the bot refused to delete; the admin confirms it is gone, which frees its slot. */
export async function markDeletedManually(serverId: string): Promise<CloudServerRecord | null> {
  const server = await CloudServerModel.findOne({ _id: serverId, status: "REVIEW" }).lean();
  if (!server || await CloudOrderModel.exists({ _id: server.orderId, status: { $in: ["PAID", "REVIEW", "ACTIVE"] } })) return null;
  await finishDeletion(server);
  return server;
}

async function expireOrder(orderId: unknown, deps: CloudDeps): Promise<void> {
  const order = await transaction(async (session) => {
    const ended = await CloudOrderModel.findOneAndUpdate({ _id: orderId, status: "ACTIVE", expiresAt: { $lte: deps.now() } }, { $set: { status: "DELETING" } }, { new: true, session }).lean();
    if (!ended) return null;
    await CloudServerModel.updateMany({ orderId: ended._id, status: { $ne: "DELETED" } }, { $set: { status: "DELETING" } }, { session });
    await CloudClaimModel.updateMany({ orderId: ended._id, open: true }, { $set: { status: "CLOSED", note: "Masa aktif habis" }, $unset: { open: "" } }, { session });
    return ended;
  });
  if (order) await deps.notify(order.telegramId, `⌛ Masa aktif VPS <code>${order.orderNumber}</code> sudah habis. Server dan datanya dihapus permanen.`);
}

/** Runs every minute. Each part is independent so one broken order cannot stop the others from being deleted. */
export async function sweepCloud(deps: CloudDeps): Promise<void> {
  const now = deps.now();
  const errors: unknown[] = [];
  const guard = async (work: () => Promise<unknown>): Promise<void> => { try { await work(); } catch (error: unknown) { errors.push(error); } };

  for (const order of await CloudOrderModel.find({ status: "ACTIVE", expiresAt: { $lte: now } }).select("_id").lean()) await guard(() => expireOrder(order._id, deps));

  for (const order of await CloudOrderModel.find({ status: "ACTIVE", expiresAt: { $gt: now, $lte: new Date(now.getTime() + 3 * 86_400_000) } }).lean()) {
    await guard(async () => {
      const key = dueReminder(now, order.readyAt!, order.expiresAt!, order.reminders);
      if (!key) return;
      const claimed = await CloudOrderModel.updateOne({ _id: order._id, status: "ACTIVE", reminders: { $ne: key } }, { $addToSet: { reminders: key } });
      if (claimed.modifiedCount === 1) await deps.notify(order.telegramId, `⏰ VPS <code>${order.orderNumber}</code> habis dalam ${REMINDER_TEXT[key]} (${formatDate(order.expiresAt!)}).\nSegera backup datamu, karena server akan dihapus permanen.`);
    });
  }

  for (const server of await CloudServerModel.find({ status: "DELETING" }).select("_id").lean()) await guard(() => destroyServer(String(server._id), deps));
  for (const order of await CloudOrderModel.find({ status: "DELETING" }).select("_id").lean()) {
    await guard(async () => {
      if (!(await CloudServerModel.exists({ orderId: order._id, status: { $ne: "DELETED" } }))) await CloudOrderModel.updateOne({ _id: order._id, status: "DELETING" }, { $set: { status: "EXPIRED", completedAt: deps.now() } });
    });
  }

  for (const server of await CloudServerModel.find({ status: { $in: ["QUEUED", "CREATING", "BOOTING", "INSTALLING"] } }).select("_id").lean()) await guard(() => deps.enqueueProvision(String(server._id)));
  for (const claim of await CloudClaimModel.find({ status: { $in: ["CHECKING", "RECOVERING"] }, open: true }).select("_id").lean()) await guard(() => deps.enqueueClaim(String(claim._id)));
  if (errors.length) throw new AggregateError(errors, "Cloud sweep finished with errors");
}
