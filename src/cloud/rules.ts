const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const CLAIM_COOLDOWN_MS = 10 * 60_000;

export interface PlanPrice { days: number; price: number }

export interface WarrantyTerms { name: string; days: number; fullTerm: boolean; maxClaims: number; fee: number }

/** A category longer than the bought duration is not offered; "no warranty" and full-term always fit. */
export function warrantyFits(category: Pick<WarrantyTerms, "days" | "fullTerm">, days: number): boolean {
  return category.fullTerm || category.days <= days;
}

/** What an order bought with this category gets. A category without days or claims is no warranty at all. */
export function warrantyFor(category: Pick<WarrantyTerms, "days" | "fullTerm" | "maxClaims">, days: number): { warrantyDays: number; maxClaims: number } {
  const warrantyDays = category.fullTerm ? days : Math.min(category.days, days);
  return warrantyDays > 0 && category.maxClaims > 0 ? { warrantyDays, maxClaims: category.maxClaims } : { warrantyDays: 0, maxClaims: 0 };
}

export function describeWarranty(category: Pick<WarrantyTerms, "days" | "fullTerm" | "maxClaims">): string {
  if (!category.fullTerm && (category.days === 0 || category.maxClaims === 0)) return "tanpa garansi";
  return `${category.fullTerm ? "selama masa aktif" : category.days + " hari"}, maks ${category.maxClaims}x klaim`;
}

/** "nama | hari | maks klaim | biaya", where hari may be "full". */
export function parseWarrantyInput(text: string): { ok: true; value: WarrantyTerms } | { ok: false; error: string } {
  const parts = text.split("|").map((part) => part.trim());
  const example = "Contoh: <code>Garansi 7 Hari | 7 | 2 | 10000</code>";
  if (parts.length !== 4) return { ok: false, error: "Harus 4 bagian dipisah |. " + example };
  const [name, rawDays, rawClaims, rawFee] = parts as [string, string, string, string];
  if (!name || name.length > 40) return { ok: false, error: "Nama wajib diisi, maksimal 40 karakter." };
  const fullTerm = /^full$/i.test(rawDays);
  if (!fullTerm && !/^\d{1,3}$/.test(rawDays)) return { ok: false, error: "Hari harus angka 0 sampai 365, atau full. " + example };
  const days = fullTerm ? 0 : Number(rawDays);
  if (days > 365) return { ok: false, error: "Hari maksimal 365." };
  if (!/^\d{1,2}$/.test(rawClaims) || Number(rawClaims) > 20) return { ok: false, error: "Maks klaim harus angka 0 sampai 20." };
  const cleanFee = rawFee.replace(/[.,]/g, "");
  if (!/^\d{1,9}$/.test(cleanFee)) return { ok: false, error: "Biaya harus angka Rupiah, 0 kalau gratis." };
  return { ok: true, value: { name, days, fullTerm, maxClaims: Number(rawClaims), fee: Number(cleanFee) } };
}

export function activationDates(readyAt: Date, days: number, warrantyDays: number): { expiresAt: Date; warrantyUntil: Date | null } {
  return {
    expiresAt: new Date(readyAt.getTime() + days * DAY_MS),
    warrantyUntil: warrantyDays > 0 ? new Date(readyAt.getTime() + Math.min(warrantyDays, days) * DAY_MS) : null,
  };
}

export type ReminderKey = "3d" | "1d" | "3h";
const REMINDERS: readonly { key: ReminderKey; beforeMs: number }[] = [
  { key: "3h", beforeMs: 3 * HOUR_MS },
  { key: "1d", beforeMs: DAY_MS },
  { key: "3d", beforeMs: 3 * DAY_MS },
];

/** Only the most urgent unsent reminder is returned, so a late sweep never sends stale ones. */
export function dueReminder(now: Date, readyAt: Date, expiresAt: Date, sent: readonly string[]): ReminderKey | null {
  const left = expiresAt.getTime() - now.getTime();
  if (left <= 0) return null;
  const total = expiresAt.getTime() - readyAt.getTime();
  const current = REMINDERS.find((item) => left <= item.beforeMs);
  if (!current || total <= current.beforeMs || sent.includes(current.key)) return null;
  return current.key;
}

export type Reachability = "open" | "closed" | "bot_offline";
export type ProviderState = "running" | "off" | "pending" | "missing" | "account_locked" | "unknown";
export type WarrantyDecision = "REJECT" | "POWER_ON" | "REBOOT" | "OFFER" | "RECOVERED" | "UNDECIDED";

export function decideWarranty(input: { access: Reachability; provider: ProviderState; recoveryTried: boolean }): WarrantyDecision {
  const { access, provider, recoveryTried } = input;
  if (access === "bot_offline" || provider === "unknown") return "UNDECIDED";
  if (access === "open") {
    if (provider !== "running") return "UNDECIDED";
    return recoveryTried ? "RECOVERED" : "REJECT";
  }
  if (provider === "missing" || provider === "account_locked") return "OFFER";
  if (provider === "pending") return "UNDECIDED";
  if (recoveryTried) return "OFFER";
  return provider === "off" ? "POWER_ON" : "REBOOT";
}

export function canClaim(input: {
  now: Date;
  status: string;
  warrantyUntil: Date | null | undefined;
  replacements: number;
  maxClaims: number;
  lastClaimAt?: Date | null;
}): { ok: true } | { ok: false; reason: string } {
  if (input.status !== "ACTIVE") return { ok: false, reason: "VPS ini sedang tidak aktif." };
  if (!input.warrantyUntil) return { ok: false, reason: "Produk ini tidak bergaransi." };
  if (input.now.getTime() > input.warrantyUntil.getTime()) return { ok: false, reason: "Masa garansi sudah habis." };
  if (input.replacements >= input.maxClaims) return { ok: false, reason: "Jatah klaim garansi sudah habis." };
  if (input.lastClaimAt && input.now.getTime() - input.lastClaimAt.getTime() < CLAIM_COOLDOWN_MS) {
    return { ok: false, reason: "Klaim terakhir baru saja diproses. Tunggu 10 menit lalu coba lagi." };
  }
  return { ok: true };
}

/** Megabits per second over time, to bytes. Gaps longer than maxGapSeconds are not filled in. */
export function integrateMbps(points: readonly (readonly [number, number])[], maxGapSeconds = 900): number {
  const sorted = points.filter(([t, v]) => Number.isFinite(t) && Number.isFinite(v) && v >= 0).sort((a, b) => a[0] - b[0]);
  let megabits = 0;
  for (let i = 1; i < sorted.length; i += 1) {
    const [t0, v0] = sorted[i - 1]!;
    const [t1, v1] = sorted[i]!;
    const seconds = t1 - t0;
    if (seconds <= 0 || seconds > maxGapSeconds) continue;
    megabits += ((v0 + v1) / 2) * seconds;
  }
  return Math.round((megabits * 1_000_000) / 8);
}

export function planSupportsImage(
  plan: { vcpus: number; memoryMb: number; diskGb: number },
  image: { minStorageGB: number; minRamGB: number; minCpuCores: number; architecture: string },
): boolean {
  // Providers sell decimal-GB disks while the installer checks binary GiB.
  const diskGiB = (plan.diskGb * 1e9) / 1024 ** 3;
  return plan.vcpus >= image.minCpuCores
    && plan.memoryMb >= image.minRamGB * 1024
    && diskGiB >= image.minStorageGB
    && (image.architecture === "x64" || image.architecture === "any");
}

/** One "hari:harga" per line or comma. Returns an error message instead of guessing. */
export function parsePriceInput(text: string): { ok: true; prices: PlanPrice[] } | { ok: false; error: string } {
  const rows = text.split(/[\n,]+/).map((row) => row.trim()).filter(Boolean);
  if (!rows.length || rows.length > 8) return { ok: false, error: "Isi 1 sampai 8 durasi." };
  const prices: PlanPrice[] = [];
  for (const row of rows) {
    if (/^\d+\s*:\s*\d+\s*:/.test(row)) return { ok: false, error: "Garansi sekarang diatur lewat menu Kategori Garansi. Kirim hari:harga saja, contoh: 30:150000" };
    const match = /^(\d{1,3})\s*:\s*(\d{1,9})$/.exec(row);
    if (!match) return { ok: false, error: `Format salah: "${row.slice(0, 40)}". Contoh: 30:150000` };
    const days = Number(match[1]), price = Number(match[2]);
    if (days < 1 || days > 365) return { ok: false, error: "Durasi harus 1 sampai 365 hari." };
    if (price < 1) return { ok: false, error: "Harga harus lebih dari 0." };
    if (prices.some((item) => item.days === days)) return { ok: false, error: `Durasi ${days} hari ditulis dua kali.` };
    prices.push({ days, price });
  }
  return { ok: true, prices: prices.sort((a, b) => a.days - b.days) };
}

export function freeSlots(limit: number | null | undefined, foreignServers: number, reservations: number): number | null {
  return typeof limit === "number" ? Math.max(0, limit - foreignServers - reservations) : null;
}

export function formatTimeLeft(now: Date, until: Date): string {
  const hours = Math.floor((until.getTime() - now.getTime()) / HOUR_MS);
  if (hours < 0) return "habis";
  if (hours < 1) return "kurang dari 1 jam";
  const days = Math.floor(hours / 24);
  return days ? `${days} hari ${hours % 24} jam` : `${hours} jam`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1e12) return (bytes / 1e12).toFixed(2) + " TB";
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(2) + " GB";
  return (bytes / 1e6).toFixed(1) + " MB";
}
