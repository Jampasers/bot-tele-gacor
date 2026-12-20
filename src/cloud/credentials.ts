import type { Types } from "mongoose";
import { CloudCredentialModel, CloudServerModel, type CloudCredentialRecord } from "../models/Cloud.js";
import { decryptSecret, encryptSecret } from "../vps/crypto.js";
import type { CloudDeps } from "./deps.js";
import { freeSlots } from "./rules.js";
import { CloudProviderError, type CloudProvider, type CloudProviderName } from "./types.js";

type Id = string | Types.ObjectId;

export function effectiveLimit(credential: Pick<CloudCredentialRecord, "serverLimit" | "manualLimit">): number | null {
  const limits = [credential.serverLimit, credential.manualLimit].filter((value): value is number => typeof value === "number");
  return limits.length ? Math.min(...limits) : null;
}

export function credentialFreeSlots(credential: CloudCredentialRecord): number | null {
  return freeSlots(effectiveLimit(credential), credential.foreignServers, credential.reservations.length);
}

export async function providerFor(deps: CloudDeps, credentialId: Id): Promise<CloudProvider> {
  const credential = await CloudCredentialModel.findById(credentialId).select("+tokenEncrypted").lean();
  if (!credential?.tokenEncrypted) throw new CloudProviderError("invalid_token");
  return deps.createProvider(credential.provider, decryptSecret(credential.tokenEncrypted));
}

/** Adding a key for an account that already exists replaces the old key, so slots are never counted twice. */
export async function addCredential(deps: CloudDeps, input: { provider: CloudProviderName; label: string; token: string }): Promise<CloudCredentialRecord> {
  const account = await deps.createProvider(input.provider, input.token).account();
  const credential = await CloudCredentialModel.findOneAndUpdate(
    { provider: input.provider, identity: account.identity },
    { $set: { label: (input.label || account.name || account.identity).slice(0, 40), tokenEncrypted: encryptSecret(input.token), accountName: account.name, enabled: true, lastError: "" } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();
  return (await refreshCredential(deps, credential._id)) ?? credential;
}

export async function refreshCredential(deps: CloudDeps, id: Id): Promise<CloudCredentialRecord | null> {
  try {
    const provider = await providerFor(deps, id);
    const [account, servers] = await Promise.all([provider.account(), provider.listServers()]);
    const current = await CloudCredentialModel.findById(id).select("reservations").lean();
    if (!current) return null;
    const own = new Set(current.reservations);
    return await CloudCredentialModel.findByIdAndUpdate(id, { $set: {
      status: account.status, accountName: account.name, serverLimit: account.serverLimit,
      usedServers: servers.length, foreignServers: servers.filter((server) => !own.has(server.name)).length,
      lastError: "", checkedAt: deps.now(),
    } }, { new: true }).lean();
  } catch (error: unknown) {
    const known = error instanceof CloudProviderError ? error : new CloudProviderError("api");
    return CloudCredentialModel.findByIdAndUpdate(id, { $set: {
      ...(known.kind === "invalid_token" ? { status: "invalid" } : {}), lastError: known.message, checkedAt: deps.now(),
    } }, { new: true }).lean();
  }
}

/** Cached view used before payment; the live check happens in reserveSlot. */
export async function hasCapacity(provider: CloudProviderName): Promise<boolean> {
  const credentials = await CloudCredentialModel.find({ provider, enabled: true, status: { $nin: ["locked", "invalid"] } }).lean();
  return credentials.some((credential) => credentialFreeSlots(credential) !== 0);
}

export async function reserveSlot(deps: CloudDeps, provider: CloudProviderName, serverName: string, exclude: readonly Id[] = []): Promise<CloudCredentialRecord | null> {
  const held = await CloudCredentialModel.findOne({ provider, reservations: serverName }).lean();
  if (held) return held;
  const candidates = await CloudCredentialModel.find({ provider, enabled: true, _id: { $nin: exclude } }).sort({ priority: 1, _id: 1 }).select("_id").lean();
  for (const candidate of candidates) {
    const live = await refreshCredential(deps, candidate._id);
    if (!live || live.lastError || live.status === "locked" || live.status === "invalid") continue;
    const limit = effectiveLimit(live);
    const reserved = await CloudCredentialModel.findOneAndUpdate(
      { _id: live._id, enabled: true, ...(limit === null ? {} : { $expr: { $lt: [{ $add: [{ $size: "$reservations" }, live.foreignServers] }, limit] } }) },
      { $addToSet: { reservations: serverName } },
      { new: true },
    ).lean();
    if (reserved) return reserved;
  }
  return null;
}

export async function releaseSlot(credentialId: Id, serverName: string): Promise<void> {
  await CloudCredentialModel.updateOne({ _id: credentialId }, { $pull: { reservations: serverName } });
}

export async function deleteCredential(id: Id): Promise<boolean> {
  if (await CloudServerModel.exists({ credentialId: id, status: { $ne: "DELETED" } })) return false;
  // The reservation condition closes the gap between the check above and a server being assigned right now.
  return (await CloudCredentialModel.deleteOne({ _id: id, reservations: { $size: 0 } })).deletedCount === 1;
}
