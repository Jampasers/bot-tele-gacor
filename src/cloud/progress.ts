import type { Types } from "mongoose";
import { CloudOrderModel, CloudServerModel, type CloudServerRecord, type CloudStage } from "../models/Cloud.js";
import { logger } from "../shared/logger.js";
import type { CloudDeps } from "./deps.js";
import { formatOrderSummary } from "./messages.js";

const KEPT_EVENTS = 40;
const STEPS: { stage: CloudStage; label: string; windows?: true; hint: string }[] = [
  { stage: "create", label: "Membuat server", hint: "Biasanya kurang dari 1 menit." },
  { stage: "boot", label: "Menyalakan server", hint: "Biasanya 1-2 menit." },
  { stage: "network", label: "Menunggu server bisa diakses", hint: "Biasanya 1-3 menit, paling lama 15 menit." },
  { stage: "prepare", label: "Menyiapkan instalasi Windows", windows: true, hint: "Biasanya beberapa menit." },
  { stage: "write", label: "Menulis Windows ke disk", windows: true, hint: "Bagian paling lama. Server memang tidak bisa diakses selama proses ini." },
  { stage: "first_boot", label: "Menyalakan Windows pertama kali", windows: true, hint: "Menunggu RDP aktif." },
];
export const stageLabel = (stage: CloudStage | null | undefined): string => STEPS.find((step) => step.stage === stage)?.label ?? "Menunggu antrean";

/** Maps the installer's own step names to what a buyer should see; null means nothing changed for them. */
export function stageOfInstallerStep(step: string): CloudStage | null {
  if (step === "waiting_boot" || step === "image_stream_write") return "write";
  if (step === "windows_first_boot" || step === "rdp_port") return "first_boot";
  return /^(ssh_|installer_|reboot$)/.test(step) ? "prepare" : null;
}

type Outcome = "done" | "failed" | "cancelled" | "review";
const OUTCOMES: Record<Outcome, { icon: string; text: string }> = {
  done: { icon: "✅", text: "✅ Selesai. Data login dikirim di pesan terpisah." },
  failed: { icon: "❌", text: "❌ Gagal di tahap ini." },
  cancelled: { icon: "⏹️", text: "⏹️ Dihentikan karena pesanan sudah berakhir." },
  review: { icon: "🔎", text: "🔎 Sedang dicek admin. Kamu tidak perlu membayar lagi." },
};

export function formatProgress(server: Pick<CloudServerRecord, "osFamily" | "claimId" | "stage" | "stageAt" | "attempt">, summary: string, now: Date, outcome?: Outcome): string {
  const steps = STEPS.filter((step) => !step.windows || server.osFamily === "windows");
  const current = Math.max(0, steps.findIndex((step) => step.stage === server.stage));
  const minutes = server.stageAt ? Math.floor((now.getTime() - server.stageAt.getTime()) / 60_000) : 0;
  return [
    server.claimId ? "🚀 <b>VPS pengganti sedang dibuat</b>" : "🚀 <b>VPS kamu sedang dibuat</b>", "", summary, "",
    ...((server.attempt ?? 1) > 1 ? [`🔁 Server sebelumnya tidak bisa dijangkau, jadi bot membuat server baru (percobaan ke-${server.attempt}).`, ""] : []),
    ...steps.map((step, index) => {
      if (outcome === "done" || index < current) return "✅ " + step.label;
      if (index > current) return "▫️ " + step.label;
      return outcome ? `${OUTCOMES[outcome].icon} <b>${step.label}</b>` : `⏳ <b>${step.label}</b>${minutes ? ` (${minutes} menit)` : ""}`;
    }),
    "", outcome ? OUTCOMES[outcome].text : "ℹ️ " + steps[current]!.hint,
  ].join("\n");
}

/** Admin log: kept on the server record and in the bot console. Never put passwords or keys in the text. */
export async function logEvent(server: Pick<CloudServerRecord, "_id" | "name">, text: string, deps: CloudDeps): Promise<void> {
  const entry = text.slice(0, 300);
  logger.info({ server: server.name }, "Cloud VPS: " + entry);
  // A problem that repeats every few seconds is stored once.
  const last = (await CloudServerModel.findById(server._id).select("events").lean())?.events?.at(-1)?.text;
  if (last !== entry) await CloudServerModel.updateOne({ _id: server._id }, { $push: { events: { $each: [{ at: deps.now(), text: entry }], $slice: -KEPT_EVENTS } } });
}

export async function enterStage(server: Pick<CloudServerRecord, "_id" | "name">, stage: CloudStage, deps: CloudDeps): Promise<void> {
  const changed = await CloudServerModel.updateOne({ _id: server._id, stage: { $ne: stage } }, { $set: { stage, stageAt: deps.now() } });
  if (changed.modifiedCount === 1) await logEvent(server, stageLabel(stage), deps);
  void refreshProgress(server._id, deps);
}

const queues = new Map<string, Promise<void>>();
const shown = new Map<string, string>();

/** Keeps one Telegram message up to date. Runs in order per server and never fails or delays the work itself. */
export function refreshProgress(serverId: Types.ObjectId, deps: CloudDeps, outcome?: Outcome): Promise<void> {
  const key = String(serverId);
  const next = (queues.get(key) ?? Promise.resolve()).then(async () => {
    const server = await CloudServerModel.findById(serverId).lean();
    // A late update must not overwrite the final text.
    if (!server || (!outcome && !["QUEUED", "CREATING", "BOOTING", "INSTALLING"].includes(server.status))) return;
    const order = await CloudOrderModel.findById(server.orderId).lean();
    if (!order) return;
    const text = formatProgress(server, formatOrderSummary(order), deps.now(), outcome);
    if (shown.get(key) === text) return;
    const messageId = await deps.showProgress(order.telegramId, server.progressMessageId ?? null, text);
    shown.set(key, text);
    if (messageId && messageId !== server.progressMessageId) await CloudServerModel.updateOne({ _id: serverId }, { $set: { progressMessageId: messageId } });
  }).catch((error: unknown) => {
    logger.warn({ serverId: key, reason: error instanceof Error ? error.message : "unknown" }, "Cloud progress update failed");
  }).finally(() => {
    if (queues.get(key) !== next) return;
    queues.delete(key);
    if (outcome) shown.delete(key);
  });
  queues.set(key, next);
  return next;
}
