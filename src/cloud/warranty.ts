import { InlineKeyboard } from "grammy";
import type { Types } from "mongoose";
import { CloudClaimModel, CloudOrderModel, CloudServerModel, type CloudClaimRecord, type CloudClaimStatus, type CloudOsChoice, type CloudServerRecord } from "../models/Cloud.js";
import { providerFor } from "./credentials.js";
import type { CloudDeps } from "./deps.js";
import { createServerRecord, isDuplicateKey, transaction } from "./orders.js";
import { canClaim, decideWarranty, type ProviderState, type Reachability } from "./rules.js";
import { CloudProviderError } from "./types.js";

const PROBES = 3;
const PROBE_GAP_MS = 40_000;
const MAX_UNDECIDED = 3;

export async function openClaim(orderId: string, telegramId: string, deps: CloudDeps): Promise<{ ok: true; claimId: string } | { ok: false; reason: string }> {
  const order = await CloudOrderModel.findOne({ _id: orderId, telegramId }).lean();
  if (!order?.currentServerId) return { ok: false, reason: "VPS tidak ditemukan." };
  if (await CloudClaimModel.exists({ orderId: order._id, open: true })) return { ok: false, reason: "Klaim untuk VPS ini masih diproses." };
  const allowed = canClaim({ ...order, warrantyUntil: order.warrantyUntil, now: deps.now() });
  if (!allowed.ok) return allowed;
  try {
    const claim = await CloudClaimModel.create({ orderId: order._id, serverId: order.currentServerId, telegramId, open: true });
    await CloudOrderModel.updateOne({ _id: order._id }, { $set: { lastClaimAt: deps.now() } });
    await deps.enqueueClaim(String(claim._id));
    return { ok: true, claimId: String(claim._id) };
  } catch (error: unknown) {
    if (isDuplicateKey(error)) return { ok: false, reason: "Klaim untuk VPS ini masih diproses." };
    throw error;
  }
}

async function checkAccess(server: CloudServerRecord, deps: CloudDeps): Promise<Reachability> {
  let result: Reachability = "closed";
  for (let i = 0; i < PROBES; i += 1) {
    if (i) await deps.sleep(PROBE_GAP_MS);
    const current = await deps.probe(server.ip!, server.osFamily);
    if (current === "open") return "open";
    // One offline reading is enough to distrust the whole round.
    if (current === "bot_offline") result = "bot_offline";
  }
  return result;
}

async function readProviderState(server: CloudServerRecord, deps: CloudDeps): Promise<ProviderState> {
  try {
    const provider = await providerFor(deps, server.credentialId!);
    if ((await provider.account()).status === "locked") return "account_locked";
    const info = await provider.getServer(server.providerServerId!);
    if (!info) return "missing";
    return info.name === server.name ? info.status : "unknown";
  } catch (error: unknown) {
    if (!(error instanceof CloudProviderError)) throw error;
    return "unknown";
  }
}

async function close(claim: CloudClaimRecord, status: CloudClaimStatus, note: string): Promise<boolean> {
  return (await CloudClaimModel.updateOne({ _id: claim._id, open: true, status: claim.status }, { $set: { status, note }, $unset: { open: "" } })).modifiedCount === 1;
}

export function offerKeyboard(claimId: string): InlineKeyboard {
  return new InlineKeyboard().text("🔁 Buat VPS Baru", "cv:rp:" + claimId).row().text("🖥️ VPS Saya", "cv:my");
}

async function offer(claim: CloudClaimRecord, deps: CloudDeps): Promise<void> {
  const moved = await CloudClaimModel.updateOne({ _id: claim._id, open: true, status: claim.status }, { $set: { status: "OFFERED", note: "Terbukti tidak bisa diakses" } });
  if (moved.modifiedCount !== 1) return;
  await deps.notify(claim.telegramId, "🛡️ <b>Klaim garansi diterima</b>\n\nVPS kamu memang tidak bisa diakses. Kamu bisa dapat VPS baru dengan spek yang sama.\n\n⚠️ Data di VPS lama tidak dipindahkan dan akan hilang. Masa aktif tetap mengikuti tanggal berakhir awal.", offerKeyboard(String(claim._id)));
}

export async function runClaim(claimId: string, deps: CloudDeps): Promise<void> {
  for (;;) {
    const claim = await CloudClaimModel.findOne({ _id: claimId, open: true, status: { $in: ["CHECKING", "RECOVERING"] } }).lean();
    if (!claim) return;
    const server = await CloudServerModel.findById(claim.serverId).lean();
    if (!server?.ip || !server.credentialId || !server.providerServerId) {
      await escalate(claim, "Data server tidak lengkap", deps);
      return;
    }
    const access = await checkAccess(server, deps);
    const provider = await readProviderState(server, deps);
    const decision = decideWarranty({ access, provider, recoveryTried: claim.recoveryTried });
    await CloudClaimModel.updateOne({ _id: claim._id }, { $set: { access, providerState: provider } });

    if (decision === "REJECT") {
      if (await close(claim, "REJECTED", "VPS bisa diakses dari bot")) await deps.notify(claim.telegramId, `ℹ️ <b>VPS kamu bisa diakses dari bot</b>\n\nLayanan ${server.osFamily === "windows" ? "RDP" : "SSH"} di <code>${server.ip}</code> menjawab dan status server aktif, jadi klaim belum bisa diterima.\n\nCoba ganti jaringan, matikan VPN, atau cek lagi username dan password.`, new InlineKeyboard().text("👨‍💼 Hubungi Admin", "admin-contact").text("🖥️ VPS Saya", "cv:my"));
      return;
    }
    if (decision === "RECOVERED") {
      if (await close(claim, "RECOVERED", "Pulih setelah dinyalakan/direstart")) await deps.notify(claim.telegramId, "✅ <b>VPS kamu sudah pulih</b>\n\nServer sudah bisa diakses lagi dengan IP dan password yang sama. Jatah klaim garansi kamu tidak berkurang.");
      return;
    }
    if (decision === "OFFER") return offer(claim, deps);
    if (decision === "POWER_ON" || decision === "REBOOT") {
      // Saved before the action so a restart cannot reboot the server again and again.
      const moved = await CloudClaimModel.updateOne({ _id: claim._id, open: true, status: claim.status }, { $set: { status: "RECOVERING", recoveryTried: true } });
      if (moved.modifiedCount !== 1) return;
      await deps.notify(claim.telegramId, `🔧 VPS tidak bisa diakses. Bot sedang ${decision === "POWER_ON" ? "menyalakan" : "merestart"} server, tunggu beberapa menit.`);
      try {
        const client = await providerFor(deps, server.credentialId);
        await (decision === "POWER_ON" ? client.powerOn(server.providerServerId) : client.reboot(server.providerServerId));
      } catch (error: unknown) {
        if (!(error instanceof CloudProviderError)) throw error;
      }
      await deps.sleep(3 * 60_000);
      continue;
    }
    if (claim.attempts + 1 >= MAX_UNDECIDED) {
      await escalate(claim, `Belum bisa dipastikan (akses: ${access}, provider: ${provider})`, deps);
      return;
    }
    await CloudClaimModel.updateOne({ _id: claim._id }, { $inc: { attempts: 1 } });
    await deps.sleep(60_000);
  }
}

async function escalate(claim: CloudClaimRecord, note: string, deps: CloudDeps): Promise<void> {
  const moved = await CloudClaimModel.updateOne({ _id: claim._id, open: true, status: claim.status }, { $set: { status: "NEEDS_ADMIN", note } });
  if (moved.modifiedCount !== 1) return;
  await deps.notify(claim.telegramId, "⏳ Bot belum bisa memastikan kondisi VPS kamu. Klaim sudah diteruskan ke admin.");
  await deps.notifyAdmins(`🛡️ Klaim garansi perlu keputusan admin.\n${note}`, new InlineKeyboard().text("Buka klaim", "cvadm:claim:" + String(claim._id)));
}

/** Creates the replacement next to the broken server; the old one is only deleted after the new one is ready. */
export async function acceptReplacement(claimId: string, telegramId: string, choice: CloudOsChoice & { region: string; regionName: string }, deps: CloudDeps): Promise<boolean> {
  const serverId = await transaction(async (session): Promise<string | null> => {
    const claim = await CloudClaimModel.findOneAndUpdate({ _id: claimId, telegramId, open: true, status: "OFFERED" }, { $set: { status: "REPLACING" } }, { new: true, session }).lean();
    if (!claim) return null;
    // Writing to the order makes this conflict with a concurrent expiry instead of racing past it.
    const order = await CloudOrderModel.findOneAndUpdate({ _id: claim.orderId, status: "ACTIVE", expiresAt: { $gt: deps.now() } }, { $set: { lastClaimAt: deps.now() } }, { new: true, session }).lean();
    if (!order || order.osFamily !== choice.osFamily || order.replacements >= order.maxClaims) throw new Error("Order tidak bisa diganti lagi.");
    const last = await CloudServerModel.findOne({ orderId: order._id }).sort({ sequence: -1 }).select("sequence").session(session).lean();
    const server = await createServerRecord(order, (last?.sequence ?? 0) + 1, session, choice, claim._id);
    await CloudClaimModel.updateOne({ _id: claim._id }, { $set: { newServerId: server._id } }, { session });
    return String(server._id);
  });
  if (serverId) await deps.enqueueProvision(serverId);
  return serverId !== null;
}

export async function resolveClaimByAdmin(claimId: string | Types.ObjectId, approve: boolean, adminId: string, deps: CloudDeps): Promise<boolean> {
  const claim = await CloudClaimModel.findOne({ _id: claimId, open: true, status: { $in: ["NEEDS_ADMIN", "OFFERED"] } }).lean();
  if (!claim) return false;
  await CloudClaimModel.updateOne({ _id: claim._id }, { $set: { adminId } });
  if (approve) {
    if (claim.status !== "OFFERED") await offer(claim, deps);
    return true;
  }
  const closed = await close(claim, "REJECTED", "Ditolak admin");
  if (closed) await deps.notify(claim.telegramId, "❌ Klaim garansi kamu ditolak admin.");
  return closed;
}
