import { VpsFreeAccessModel, type VpsFreeAccessRecord } from "../database/models/index.js";

export type ParsedFreeAccessDuration =
  | { ok: true; expiresAt: Date | null; label: string }
  | { ok: false; error: string };

const PERMANENT_KEYWORDS = new Set([
  "selamanya",
  "forever",
  "permanent",
  "permanen",
  "unlimited",
  "lifetime",
  "0",
]);

/**
 * Parses a human-friendly duration string:
 *   - "selamanya" / "forever" / "permanen" / "0" -> permanent (expiresAt = null)
 *   - "30m" / "30menit" -> minutes
 *   - "12h" / "12j" / "12jam" -> hours
 *   - "7d" / "7hari" / "7" -> days
 *   - "2w" / "2minggu" -> weeks
 *   - "1mo" / "1bln" / "1bulan" -> months (30 days)
 */
export function parseFreeAccessDuration(raw: string, now = new Date()): ParsedFreeAccessDuration {
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, "");
  if (!normalized) {
    return {
      ok: false,
      error: "Durasi kosong. Contoh: selamanya, 12h (jam), 7d (hari), 2w (minggu), 1mo (bulan).",
    };
  }

  if (PERMANENT_KEYWORDS.has(normalized)) {
    return { ok: true, expiresAt: null, label: "Selamanya (Permanen)" };
  }

  const match = /^(\d+)(m|min|menit|h|j|jam|d|hari|w|minggu|mo|bln|bulan)?$/.exec(normalized);
  if (!match) {
    return {
      ok: false,
      error: "Format durasi tidak valid. Gunakan: selamanya, 30m, 12h, 7d, 2w, atau 1mo.",
    };
  }

  const amount = Number.parseInt(match[1] ?? "", 10);
  const unit = match[2] ?? "d";
  if (!Number.isSafeInteger(amount) || amount < 1) {
    return { ok: false, error: "Angka durasi harus lebih dari 0." };
  }

  let durationMs = 0;
  let unitLabel = "";
  if (unit === "m" || unit === "min" || unit === "menit") {
    if (amount > 525_600) return { ok: false, error: "Durasi menit terlalu besar." };
    durationMs = amount * 60_000;
    unitLabel = amount + " menit";
  } else if (unit === "h" || unit === "j" || unit === "jam") {
    if (amount > 87_600) return { ok: false, error: "Durasi jam terlalu besar." };
    durationMs = amount * 3_600_000;
    unitLabel = amount + " jam";
  } else if (unit === "d" || unit === "hari") {
    if (amount > 3_650) return { ok: false, error: "Durasi hari maksimal 3650 hari (atau pakai selamanya)." };
    durationMs = amount * 86_400_000;
    unitLabel = amount + " hari";
  } else if (unit === "w" || unit === "minggu") {
    if (amount > 520) return { ok: false, error: "Durasi minggu maksimal 520 minggu (atau pakai selamanya)." };
    durationMs = amount * 7 * 86_400_000;
    unitLabel = amount + " minggu";
  } else {
    if (amount > 120) return { ok: false, error: "Durasi bulan maksimal 120 bulan (atau pakai selamanya)." };
    durationMs = amount * 30 * 86_400_000;
    unitLabel = amount + " bulan";
  }

  return {
    ok: true,
    expiresAt: new Date(now.getTime() + durationMs),
    label: unitLabel,
  };
}

export function isFreeAccessActive(
  grant: Pick<VpsFreeAccessRecord, "isActive" | "expiresAt"> | null | undefined,
  now = new Date(),
): boolean {
  if (!grant || !grant.isActive) return false;
  if (grant.expiresAt === null || grant.expiresAt === undefined) return true;
  return grant.expiresAt.getTime() > now.getTime();
}

export function formatFreeAccessExpiry(expiresAt: Date | null | undefined, now = new Date()): string {
  if (!expiresAt) return "Selamanya (Permanen)";
  const remainingMs = Math.max(0, expiresAt.getTime() - now.getTime());
  const days = Math.floor(remainingMs / 86_400_000);
  const hours = Math.floor((remainingMs % 86_400_000) / 3_600_000);
  const minutes = Math.floor((remainingMs % 3_600_000) / 60_000);
  const remainText = days > 0
    ? days + " hari " + hours + " jam lagi"
    : hours > 0
      ? hours + " jam " + minutes + " menit lagi"
      : Math.max(1, minutes) + " menit lagi";
  return expiresAt.toLocaleString("id-ID") + " (" + remainText + ")";
}

export async function getActiveVpsFreeAccess(
  telegramId: string,
  now = new Date(),
): Promise<VpsFreeAccessRecord | null> {
  const cleanId = telegramId.trim();
  if (!cleanId) return null;
  const grant = await VpsFreeAccessModel.findOne({
    telegramId: cleanId,
    isActive: true,
    $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
  }).lean<VpsFreeAccessRecord>();
  return isFreeAccessActive(grant, now) ? grant : null;
}

export async function grantVpsFreeAccess(input: {
  telegramId: string;
  expiresAt: Date | null;
  grantedBy: string;
  note?: string;
}): Promise<VpsFreeAccessRecord> {
  const doc = await VpsFreeAccessModel.findOneAndUpdate(
    { telegramId: input.telegramId.trim() },
    {
      $set: {
        telegramId: input.telegramId.trim(),
        expiresAt: input.expiresAt,
        grantedBy: input.grantedBy.trim(),
        note: (input.note ?? "").trim().slice(0, 200),
        isActive: true,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean<VpsFreeAccessRecord>();
  if (!doc) throw new Error("Gagal menyimpan free akses VPS.");
  return doc;
}

export async function revokeVpsFreeAccess(telegramId: string): Promise<boolean> {
  const result = await VpsFreeAccessModel.updateOne(
    { telegramId: telegramId.trim(), isActive: true },
    { $set: { isActive: false } },
  );
  return result.modifiedCount > 0;
}

export async function listActiveVpsFreeAccess(now = new Date()): Promise<VpsFreeAccessRecord[]> {
  const rows = await VpsFreeAccessModel.find({
    isActive: true,
    $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
  })
    .sort({ updatedAt: -1 })
    .limit(50)
    .lean<VpsFreeAccessRecord[]>();
  return rows.filter((row) => isFreeAccessActive(row, now));
}
