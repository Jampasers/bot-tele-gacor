import { CloudCredentialModel, CloudServerModel, type CloudCredentialRecord } from "../models/Cloud.js";
import { credentialFreeSlots, providerFor, refreshCredential } from "./credentials.js";
import type { CloudDeps } from "./deps.js";
import { escapeHtml } from "./messages.js";
import { CloudProviderError } from "./types.js";

/** DigitalOcean keeps metrics for a limited time, so one catch-up never asks for more than a week. */
const MAX_WINDOW_MS = 7 * 86_400_000;

export function accountAlerts(credential: CloudCredentialRecord): Map<string, string> {
  const alerts = new Map<string, string>();
  const free = credentialFreeSlots(credential);
  if (free !== null && free <= 2) alerts.set("slots", `Sisa slot server: ${free}`);
  if (credential.trafficUsedGb !== null && credential.trafficQuotaGb && credential.trafficUsedGb / credential.trafficQuotaGb >= 0.8) {
    alerts.set("traffic", `Pool traffic terpakai ${Math.round((credential.trafficUsedGb / credential.trafficQuotaGb) * 100)}%`);
  }
  if (credential.status === "locked") alerts.set("locked", "Akun terkunci di provider");
  if (credential.status === "invalid") alerts.set("invalid", "API key tidak valid");
  return alerts;
}

export async function monitorAccounts(deps: CloudDeps): Promise<void> {
  for (const { _id } of await CloudCredentialModel.find({ enabled: true }).select("_id").lean()) {
    const live = await refreshCredential(deps, _id);
    if (!live) continue;
    const traffic = await providerFor(deps, _id).then((provider) => provider.accountTraffic()).catch(() => null);
    const credential = await CloudCredentialModel.findByIdAndUpdate(_id, { $set: { trafficUsedGb: traffic?.usedGb ?? null, trafficQuotaGb: traffic?.quotaGb ?? null } }, { new: true }).lean();
    if (!credential) continue;
    const alerts = accountAlerts(credential);
    const fresh = [...alerts].filter(([key]) => !credential.alerts.includes(key)).map(([, text]) => text);
    await CloudCredentialModel.updateOne({ _id }, { $set: { alerts: [...alerts.keys()] } });
    if (fresh.length) await deps.notifyAdmins(`📊 <b>${escapeHtml(credential.label)}</b> (${credential.provider})\n${fresh.join("\n")}`);
  }
}

export async function sampleTraffic(deps: CloudDeps): Promise<void> {
  for (const server of await CloudServerModel.find({ status: "READY", providerServerId: { $ne: null }, credentialId: { $ne: null } }).lean()) {
    const until = deps.now();
    const since = new Date(Math.max((server.trafficAt ?? server.readyAt ?? until).getTime(), until.getTime() - MAX_WINDOW_MS));
    if (until.getTime() - since.getTime() < 60_000) continue;
    try {
      const reading = await (await providerFor(deps, server.credentialId!)).serverTraffic(server.providerServerId!, since, until);
      const set = { trafficAt: until, trafficEstimated: reading.estimated };
      // Conditional on the previous sample time, so overlapping runs cannot count the same window twice.
      await CloudServerModel.updateOne({ _id: server._id, trafficAt: server.trafficAt ?? null }, reading.mode === "add"
        ? { $set: set, $inc: { trafficInBytes: reading.inBytes, trafficOutBytes: reading.outBytes } }
        : { $set: { ...set, trafficInBytes: reading.inBytes, trafficOutBytes: reading.outBytes } });
    } catch (error: unknown) {
      if (!(error instanceof CloudProviderError)) throw error;
    }
  }
}
