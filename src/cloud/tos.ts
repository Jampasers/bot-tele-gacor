import { BotConfigModel, UserModel } from "../database/models/index.js";

export const MAX_TOS_LENGTH = 3500;
const DEFAULT_TOS = `1. VPS/RDP dilarang dipakai untuk kegiatan ilegal, termasuk DDoS, hacking, port scanning, phishing, penipuan, spam, penyebaran malware, dan mining kripto.
2. Kalau melanggar, server dihapus kapan saja tanpa pemberitahuan dan tanpa refund.
3. Kamu bertanggung jawab atas semua aktivitas di server kamu.
4. Masa aktif tidak bisa diperpanjang. Saat habis, server dan semua datanya dihapus permanen.
5. Backup data adalah tanggung jawab kamu.
6. Garansi hanya berlaku kalau server terbukti tidak bisa diakses, sesuai masa garansi dan maksimal klaim yang tertera.`;

/** The version changes with every edit, so buyers are asked again and an old button cannot accept new terms. */
export async function getCloudTos(): Promise<{ text: string; version: number }> {
  const config = await BotConfigModel.findOne().select("cloudTosText cloudTosVersion").lean();
  return { text: config?.cloudTosText || DEFAULT_TOS, version: config?.cloudTosVersion ?? 0 };
}

export async function saveCloudTos(text: string): Promise<void> {
  const { version } = await getCloudTos();
  await BotConfigModel.findOneAndUpdate({}, { $set: { cloudTosText: text, cloudTosVersion: Math.max(Date.now(), version + 1) } }, { upsert: true });
}

export async function hasAcceptedTos(telegramId: string, version: number): Promise<boolean> {
  return (await UserModel.exists({ telegramId, cloudTosVersion: version })) !== null;
}

/** False when the buyer has no account yet. */
export async function acceptCloudTos(telegramId: string, version: number): Promise<boolean> {
  return (await UserModel.updateOne({ telegramId }, { $set: { cloudTosVersion: version, cloudTosAcceptedAt: new Date() } })).matchedCount === 1;
}
