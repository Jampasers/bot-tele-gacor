import { InlineKeyboard, type Bot } from "grammy";
import { markDeletedManually } from "../../cloud/cleanup.js";
import { addCredential, credentialFreeSlots, deleteCredential, effectiveLimit, providerFor, refreshCredential } from "../../cloud/credentials.js";
import type { CloudDeps } from "../../cloud/deps.js";
import { escapeHtml, formatDate, formatOrderSummary, formatSpec, rupiah } from "../../cloud/messages.js";
import { stageLabel } from "../../cloud/progress.js";
import { refundCloudOrder, terminateCloudOrder } from "../../cloud/orders.js";
import { rebootCloudServer, retryReviewedServer } from "../../cloud/provision.js";
import { describeWarranty, formatBytes, formatTimeLeft, parsePriceInput, parseWarrantyInput } from "../../cloud/rules.js";
import { getCloudTos, MAX_TOS_LENGTH, saveCloudTos } from "../../cloud/tos.js";
import { CloudProviderError, PROVIDER_LABELS, type CloudProviderName, type CloudRegion, type CloudSize } from "../../cloud/types.js";
import { resolveClaimByAdmin } from "../../cloud/warranty.js";
import { CloudClaimModel, CloudCredentialModel, CloudOrderModel, CloudPlanModel, CloudServerModel, CloudWarrantyModel, type CloudCredentialRecord } from "../../models/Cloud.js";
import { adminOnly, writeAdminAudit } from "../../modules/admin/auth.js";
import type { AdminContext } from "../../modules/admin/panel.js";
import { decryptSecret } from "../../vps/crypto.js";
import { show } from "../cloud/shared.js";

const maskKey = (token: string): string => (token.length <= 10 ? "•".repeat(token.length) : `${token.slice(0, 4)}…${token.slice(-4)}`);

export type CloudAdminAction =
  | { type: "cloud_key"; provider: CloudProviderName }
  | { type: "cloud_tos" }
  | { type: "cloud_warranty"; warrantyId?: string }
  | { type: "cloud_limit"; credentialId: string }
  | { type: "cloud_prices" | "cloud_winfee"; planId: string };

const PAGE = 8;
const ID = "([a-f\\d]{24})";
const back = (label: string, data: string): InlineKeyboard => new InlineKeyboard().text("⬅️ " + label, data);
const limitText = (credential: CloudCredentialRecord): string => {
  const limit = effectiveLimit(credential);
  return limit === null ? `${credential.usedServers} terpakai · limit belum diisi` : `sisa ${credentialFreeSlots(credential)} dari ${limit}`;
};
const trafficText = (credential: CloudCredentialRecord): string => credential.trafficQuotaGb === null || credential.trafficUsedGb === null
  ? "belum tersedia" : `${credential.trafficUsedGb.toFixed(0)} / ${credential.trafficQuotaGb.toFixed(0)} GB`;

interface Catalog { sizes: CloudSize[]; regions: CloudRegion[]; at: number }

export function registerCloudAdmin(bot: Bot<AdminContext>, deps: CloudDeps): void {
  const catalogs = new Map<CloudProviderName, Catalog>();
  async function catalog(provider: CloudProviderName): Promise<Catalog> {
    const cached = catalogs.get(provider);
    if (cached && Date.now() - cached.at < 10 * 60_000) return cached;
    const credential = await CloudCredentialModel.findOne({ provider, enabled: true, status: { $ne: "invalid" } }).sort({ priority: 1 }).select("_id").lean();
    if (!credential) throw new Error(`Tambahkan API key ${PROVIDER_LABELS[provider]} dulu.`);
    const client = await providerFor(deps, credential._id);
    const [sizes, regions] = await Promise.all([client.sizes(), client.regions()]);
    const fresh = { sizes: sizes.sort((a, b) => a.monthlyUsd - b.monthlyUsd), regions, at: Date.now() };
    catalogs.set(provider, fresh);
    return fresh;
  }
  const regionsFor = (data: Catalog, slug: string): CloudRegion[] => {
    const allowed = data.sizes.find((size) => size.slug === slug)?.regions ?? [];
    return data.regions.filter((region) => !allowed.length || allowed.includes(region.slug)).map(({ slug: id, name }) => ({ slug: id, name }));
  };
  const audit = (ctx: AdminContext, action: string, resource: string, resourceId: string, metadata: Record<string, string | number | boolean> = {}): Promise<void> =>
    writeAdminAudit({ actorId: String(ctx.from?.id), action, resource, resourceId, metadata });
  const fail = (ctx: AdminContext, error: unknown, target: string): Promise<void> => {
    if (!(error instanceof Error)) throw error;
    return show(ctx, "⚠️ " + escapeHtml(error.message), back("Kembali", target));
  };
  const ask = async (ctx: AdminContext, action: CloudAdminAction, text: string, cancel: string): Promise<void> => {
    // Other text flows run first in the bot, so a half-finished one would swallow this answer (or an API key).
    ctx.session.userAction = undefined;
    ctx.session.vpsAction = undefined;
    ctx.session.adminAction = action;
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("❌ Batal", cancel) });
  };

  async function showHome(ctx: AdminContext): Promise<void> {
    const [credentials, active, busy, review, claims] = await Promise.all([
      CloudCredentialModel.find().sort({ priority: 1, _id: 1 }).lean(), CloudOrderModel.countDocuments({ status: "ACTIVE" }), CloudOrderModel.countDocuments({ status: "PAID" }),
      CloudServerModel.countDocuments({ status: "REVIEW" }), CloudClaimModel.countDocuments({ open: true }),
    ]);
    await show(ctx, [
      "☁️ <b>CLOUD VPS</b>", "━━━━━━━━━━━━━━━━━━━━", "",
      ...(credentials.length ? credentials.map((item) => `${item.enabled && !item.lastError && item.status !== "locked" ? "🟢" : "🔴"} <b>${escapeHtml(item.label)}</b> · ${PROVIDER_LABELS[item.provider]}\n   Server: ${limitText(item)}\n   Traffic: ${trafficText(item)}`) : ["<i>Belum ada API key.</i>"]),
      "", `🗄️ VPS aktif: <b>${active}</b> · dibuat: ${busy}`, `🔎 Perlu dicek: <b>${review}</b> · 🛡️ Klaim: <b>${claims}</b>`,
    ].join("\n"), new InlineKeyboard().text("🔑 API Key", "cvadm:acc").text("📦 Produk", "cvadm:prod").row()
      .text("🧾 Pesanan", "cvadm:ord:1").text("🛡️ Klaim Garansi", "cvadm:claims").row().text("📈 Traffic VPS", "cvadm:traffic").text("📜 Edit TOS", "cvadm:tos").row().text("🛡️ Kategori Garansi", "cvadm:wcl").row().text("⬅️ Panel", "panel:home"));
  }
  async function showTos(ctx: AdminContext): Promise<void> {
    await show(ctx, "📜 <b>TOS VPS/RDP</b>\nIni yang harus disetujui buyer sebelum memilih spek:\n\n" + escapeHtml((await getCloudTos()).text),
      new InlineKeyboard().text("✏️ Ubah TOS", "cvadm:tosed").row().text("⬅️ Cloud VPS", "cvadm:home"));
  }
  async function showWarranties(ctx: AdminContext): Promise<void> {
    const items = await CloudWarrantyModel.find().sort({ fee: 1, days: 1, _id: 1 }).lean();
    const kb = new InlineKeyboard();
    for (const item of items.slice(0, 30)) kb.text(`${item.isActive ? "🟢" : "🔴"} ${item.name} · ${rupiah(item.fee)}`, "cvadm:wc:" + String(item._id)).row();
    await show(ctx, [
      "🛡️ <b>KATEGORI GARANSI</b>", "Berlaku untuk semua produk Cloud VPS. Buyer memilih salah satu setelah memilih durasi.", "",
      ...(items.length ? items.map((item) => `${item.isActive ? "🟢" : "🔴"} <b>${escapeHtml(item.name)}</b>: ${describeWarranty(item)} · ${rupiah(item.fee)}`) : ["<i>Belum ada kategori. Tanpa kategori, semua order tidak bergaransi.</i>"]),
      "", "<i>Kategori yang harinya lebih panjang dari durasi yang dibeli tidak ditampilkan ke buyer.</i>",
    ].join("\n"), kb.text("➕ Tambah Kategori", "cvadm:wcadd").row().text("⬅️ Cloud VPS", "cvadm:home"));
  }
  async function showWarranty(ctx: AdminContext, id: string): Promise<void> {
    const item = await CloudWarrantyModel.findById(id).lean();
    if (!item) return show(ctx, "Kategori tidak ditemukan.", back("Kategori Garansi", "cvadm:wcl"));
    await show(ctx, [
      `🛡️ <b>${escapeHtml(item.name)}</b>`, "", `Garansi: ${describeWarranty(item)}`, `Biaya tambahan: ${rupiah(item.fee)}`, `Status: ${item.isActive ? "🟢 ditawarkan" : "🔴 disembunyikan"}`,
      "", "<i>Perubahan hanya berlaku untuk order baru.</i>",
    ].join("\n"), new InlineKeyboard().text("✏️ Ubah", "cvadm:wced:" + id).text(item.isActive ? "🔴 Sembunyikan" : "🟢 Tawarkan", "cvadm:wctg:" + id).row()
      .text("🗑️ Hapus", "cvadm:wcdel:" + id).row().text("⬅️ Kategori Garansi", "cvadm:wcl"));
  }
  const WARRANTY_HELP = "Format: <code>nama | hari | maks klaim | biaya</code>\n\nContoh:\n<code>Tanpa Garansi | 0 | 0 | 0</code>\n<code>Garansi 7 Hari | 7 | 2 | 10000</code>\n<code>Full Garansi | full | 3 | 25000</code>\n\n<code>full</code> berarti garansi selama masa aktif.";
  async function showAccount(ctx: AdminContext, id: string, reveal = false): Promise<void> {
    const item = await CloudCredentialModel.findById(id).select("+tokenEncrypted").lean();
    if (!item) return show(ctx, "API key tidak ditemukan.", back("API Key", "cvadm:acc"));
    let token = "";
    try { token = item.tokenEncrypted ? decryptSecret(item.tokenEncrypted) : ""; } catch { token = ""; }
    const keyLine = !token ? "Key: <i>tidak bisa dibaca</i>"
      : reveal ? `Key: <code>${escapeHtml(token)}</code>\n<i>Tekan Sembunyikan setelah selesai menyalin.</i>`
      : `Key: <code>${escapeHtml(maskKey(token))}</code>`;
    await show(ctx, [
      `🔑 <b>${escapeHtml(item.label)}</b> · ${PROVIDER_LABELS[item.provider]}`, "", keyLine, `Akun: ${escapeHtml(item.accountName || "-")}`, `Status: ${item.enabled ? "dipakai" : "dimatikan"} · akun ${item.status}`,
      `Server: ${limitText(item)}`, `   ${item.reservations.length} dari bot · ${item.foreignServers} di luar bot`, `Limit manual: ${item.manualLimit ?? "tidak diisi"}`, `Pool traffic bulan ini: ${trafficText(item)}`,
      item.checkedAt ? `Dicek: ${formatDate(item.checkedAt)}` : "", item.lastError ? `⚠️ ${escapeHtml(item.lastError)}` : "",
      item.provider === "linode" && item.manualLimit === null ? "\nℹ️ Linode tidak menyediakan data limit lewat API. Isi limit manual supaya bot tahu kapan harus berhenti jual." : "",
    ].filter(Boolean).join("\n"), new InlineKeyboard().text(reveal ? "🙈 Sembunyikan Key" : "👁️ Lihat Key", (reveal ? "cvadm:a:" : "cvadm:akey:") + id).row()
      .text("🔄 Cek Sekarang", "cvadm:chk:" + id).text("🔢 Limit Manual", "cvadm:lim:" + id).row()
      .text(item.enabled ? "🔴 Matikan" : "🟢 Aktifkan", "cvadm:atg:" + id).text("🗑️ Hapus", "cvadm:adel:" + id).row().text("⬅️ API Key", "cvadm:acc"));
  }
  async function showPlan(ctx: AdminContext, id: string): Promise<void> {
    const plan = await CloudPlanModel.findById(id).lean();
    if (!plan) return show(ctx, "Produk tidak ditemukan.", back("Produk", "cvadm:prod"));
    const kb = new InlineKeyboard().text("💰 Durasi & Harga", "cvadm:pr:" + id).row();
    kb.text(plan.windowsEnabled ? "🪟 Windows: ON" : "🪟 Windows: OFF", "cvadm:wt:" + id).text("💵 Biaya Windows", "cvadm:wf:" + id).row()
      .text("📍 Region", `cvadm:rg:${id}`).row().text(plan.isActive ? "🔴 Berhenti Jual" : "🟢 Mulai Jual", "cvadm:ptg:" + id).text("🗑️ Hapus", "cvadm:pdel:" + id).row().text("⬅️ Produk", "cvadm:prod");
    await show(ctx, [
      `📦 <b>${PROVIDER_LABELS[plan.provider]}</b> · <code>${plan.size}</code>`, formatSpec(plan), `Modal provider: $${plan.monthlyUsd}/bulan`, `Status: ${plan.isActive ? "🟢 dijual" : "🔴 tidak dijual"}`, "",
      "<b>Durasi & harga</b>", ...(plan.prices.length ? plan.prices.map((item) => `• ${item.days} hari · ${rupiah(item.price)}`) : ["<i>Belum diisi</i>"]), "",
      "🛡️ Garansi: ikut Kategori Garansi", plan.windowsEnabled ? `🪟 Windows dijual, biaya tambahan ${rupiah(plan.windowsFee)}` : "🪟 Windows tidak dijual",
      ...(plan.provider === "linode" && !plan.windowsEnabled ? ["<i>Coba beli 1 RDP Linode sendiri dulu sebelum menjual Windows di sini.</i>"] : []), `Region: ${escapeHtml(plan.regions.map((item) => item.name).join(", ") || "belum dipilih")}`,
    ].join("\n"), kb);
  }
  async function showRegions(ctx: AdminContext, id: string): Promise<void> {
    const plan = await CloudPlanModel.findById(id).lean();
    if (!plan) return show(ctx, "Produk tidak ditemukan.", back("Produk", "cvadm:prod"));
    try {
      const kb = new InlineKeyboard();
      regionsFor(await catalog(plan.provider), plan.size).slice(0, 80).forEach((region, index) => {
        kb.text((plan.regions.some((item) => item.slug === region.slug) ? "✅ " : "▫️ ") + region.name, `cvadm:rt:${id}:${region.slug}`);
        if (index % 2) kb.row();
      });
      await show(ctx, "📍 <b>Region yang dijual</b>\n\nTekan untuk memilih atau menghapus.", kb.row().text("⬅️ Produk", "cvadm:plan:" + id));
    } catch (error: unknown) { await fail(ctx, error, "cvadm:plan:" + id); }
  }
  async function showOrder(ctx: AdminContext, id: string): Promise<void> {
    const order = await CloudOrderModel.findById(id).lean();
    if (!order) return show(ctx, "Pesanan tidak ditemukan.", back("Pesanan", "cvadm:ord:1"));
    const servers = await CloudServerModel.find({ orderId: id }).sort({ sequence: 1 }).lean();
    const accounts = new Map((await CloudCredentialModel.find().select("label").lean()).map((item) => [String(item._id), item.label]));
    const kb = new InlineKeyboard();
    for (const server of servers.filter((item) => item.status === "REVIEW")) {
      if (["PAID", "REVIEW", "ACTIVE"].includes(order.status)) kb.text("🔁 Coba Lagi #" + server.sequence, "cvadm:retry:" + String(server._id)).row();
      else kb.text("✅ Server #" + server.sequence + " sudah dihapus manual", "cvadm:gone:" + String(server._id)).row();
    }
    if (["PAID", "REVIEW", "ACTIVE"].includes(order.status)) {
      for (const server of servers.filter((item) => ["READY", "REVIEW"].includes(item.status) && item.credentialId && item.providerServerId)) {
        kb.text("🔄 Restart VPS #" + server.sequence, "cvadm:rb:" + String(server._id)).row();
      }
      kb.text("💸 Refund & Hapus Server", "cvadm:rf:" + id).row().text("🚫 Hapus Tanpa Refund", "cvadm:tm:" + id).row();
    }
    const latest = servers.at(-1);
    const building = latest && ["QUEUED", "CREATING", "BOOTING", "INSTALLING"].includes(latest.status);
    const log = (latest?.events ?? []).slice(-8).map((event) => `<code>${event.at.toLocaleTimeString("id-ID", { timeZone: "Asia/Jakarta" })}</code> ${escapeHtml(event.text)}`);
    await show(ctx, [
      formatOrderSummary(order), `👤 Buyer: <code>${order.telegramId}</code>`, `💰 ${rupiah(order.price)} · ${order.paymentMethod}`, `📌 Status: <b>${order.status}</b>`,
      order.expiresAt ? `📅 Berakhir: ${formatDate(order.expiresAt)}` : "", order.warrantyUntil ? `🛡️ Garansi: ${formatDate(order.warrantyUntil)} · klaim ${order.replacements}/${order.maxClaims}` : "", order.failureReason ? `⚠️ ${escapeHtml(order.failureReason)}` : "",
      ...servers.map((server) => `\n#${server.sequence} <code>${server.name}</code> · ${server.status}\n   ${accounts.get(String(server.credentialId)) ? escapeHtml(accounts.get(String(server.credentialId))!) : "-"} · IP ${server.ip ?? "-"}\n   Traffic ↓ ${formatBytes(server.trafficInBytes)} ↑ ${formatBytes(server.trafficOutBytes)}${server.trafficEstimated ? " (perkiraan)" : ""}${server.error ? `\n   ⚠️ ${escapeHtml(server.error)}` : ""}`),
      building ? `\n⏳ Tahap: <b>${stageLabel(latest.stage)}</b>` : "",
      log.length ? `\n📜 <b>Log server #${latest!.sequence}</b>\n${log.join("\n")}` : "",
    ].filter(Boolean).join("\n"), kb.text("🔄 Refresh", "cvadm:o:" + id).text("⬅️ Pesanan", "cvadm:ord:1"));
  }

  bot.callbackQuery(/^cvadm:/, adminOnly, async (ctx, next) => {
    if (ctx.chat?.type !== "private") return void await ctx.answerCallbackQuery({ text: "Buka menu ini di chat pribadi dengan bot.", show_alert: true });
    await ctx.answerCallbackQuery();
    // Leaving an input prompt through any button cancels it.
    if (ctx.session.adminAction?.type.startsWith("cloud_")) ctx.session.adminAction = undefined;
    await next();
  });
  bot.callbackQuery("cvadm:home", showHome);

  bot.callbackQuery("cvadm:tos", showTos);
  bot.callbackQuery("cvadm:wcl", showWarranties);
  bot.callbackQuery("cvadm:wcadd", (ctx) => ask(ctx, { type: "cloud_warranty" }, "🛡️ <b>Tambah kategori garansi</b>\n\n" + WARRANTY_HELP, "cvadm:wcl"));
  bot.callbackQuery(new RegExp(`^cvadm:wc:${ID}$`), (ctx) => showWarranty(ctx, ctx.match[1]!));
  bot.callbackQuery(new RegExp(`^cvadm:wced:${ID}$`), async (ctx) => {
    const item = await CloudWarrantyModel.findById(ctx.match[1]).lean();
    if (!item) return show(ctx, "Kategori tidak ditemukan.", back("Kategori Garansi", "cvadm:wcl"));
    const current = `${item.name} | ${item.fullTerm ? "full" : item.days} | ${item.maxClaims} | ${item.fee}`;
    await ask(ctx, { type: "cloud_warranty", warrantyId: ctx.match[1]! }, `✏️ <b>Ubah kategori</b>\n\nSaat ini: <code>${escapeHtml(current)}</code>\n\n` + WARRANTY_HELP, "cvadm:wc:" + ctx.match[1]);
  });
  bot.callbackQuery(new RegExp(`^cvadm:wctg:${ID}$`), async (ctx) => {
    const item = await CloudWarrantyModel.findById(ctx.match[1]).lean();
    if (!item) return show(ctx, "Kategori tidak ditemukan.", back("Kategori Garansi", "cvadm:wcl"));
    await CloudWarrantyModel.updateOne({ _id: item._id }, { $set: { isActive: !item.isActive } });
    await audit(ctx, "CLOUD_WARRANTY_TOGGLED", "cloud_warranty", ctx.match[1]!, { active: !item.isActive });
    await showWarranty(ctx, ctx.match[1]!);
  });
  bot.callbackQuery(new RegExp(`^cvadm:wcdel:${ID}$`), (ctx) => show(ctx, "🗑️ Hapus kategori ini? Order yang sudah dibeli tetap memakai garansinya.", new InlineKeyboard().text("Ya, hapus", "cvadm:wcdelok:" + ctx.match[1]).text("Batal", "cvadm:wc:" + ctx.match[1])));
  bot.callbackQuery(new RegExp(`^cvadm:wcdelok:${ID}$`), async (ctx) => {
    await CloudWarrantyModel.deleteOne({ _id: ctx.match[1] });
    await audit(ctx, "CLOUD_WARRANTY_DELETED", "cloud_warranty", ctx.match[1]!);
    await showWarranties(ctx);
  });
  bot.callbackQuery("cvadm:tosed", (ctx) => ask(ctx, { type: "cloud_tos" }, `📜 Kirim teks TOS yang baru, maksimal ${MAX_TOS_LENGTH} karakter dalam satu pesan.\n\nSemua buyer akan diminta menyetujui ulang sebelum membeli lagi.`, "cvadm:tos"));

  // Accounts
  bot.callbackQuery("cvadm:acc", async (ctx) => {
    const kb = new InlineKeyboard();
    for (const item of await CloudCredentialModel.find().sort({ priority: 1, _id: 1 }).lean()) kb.text(`${item.enabled ? "🟢" : "🔴"} ${item.label} · ${limitText(item)}`, "cvadm:a:" + String(item._id)).row();
    kb.text("➕ DigitalOcean", "cvadm:add:digitalocean").text("➕ Linode", "cvadm:add:linode").row().text("⬅️ Cloud VPS", "cvadm:home");
    await show(ctx, "🔑 <b>API KEY</b>\n\nKalau ada beberapa akun, bot pindah ke akun berikutnya saat slot habis.", kb);
  });
  bot.callbackQuery(/^cvadm:add:(digitalocean|linode)$/, async (ctx) => {
    const provider = ctx.match[1] as CloudProviderName;
    await ask(ctx, { type: "cloud_key", provider }, `🔑 Kirim API key <b>${PROVIDER_LABELS[provider]}</b>.\n\n${provider === "digitalocean"
      ? "Izin: baca dan tulis Droplet, baca account, regions, sizes, monitoring, dan billing. Paling gampang pakai Full Access."
      : "Izin: Linodes Read/Write dan Account Read Only."}\n\nPesan berisi key langsung dihapus bot dan key disimpan terenkripsi.`, "cvadm:acc");
  });
  bot.callbackQuery(new RegExp(`^cvadm:a:${ID}$`), (ctx) => showAccount(ctx, ctx.match[1]!));
  bot.callbackQuery(new RegExp(`^cvadm:akey:${ID}$`), async (ctx) => {
    await audit(ctx, "CLOUD_KEY_VIEWED", "cloud_credential", ctx.match[1]!);
    await showAccount(ctx, ctx.match[1]!, true);
  });
  bot.callbackQuery(new RegExp(`^cvadm:chk:${ID}$`), async (ctx) => { await refreshCredential(deps, ctx.match[1]!); await showAccount(ctx, ctx.match[1]!); });
  bot.callbackQuery(new RegExp(`^cvadm:lim:${ID}$`), (ctx) => ask(ctx, { type: "cloud_limit", credentialId: ctx.match[1]! }, "🔢 Kirim jumlah maksimal server di akun ini, termasuk server di luar bot.\nKirim <code>-</code> untuk mengosongkan.", "cvadm:a:" + ctx.match[1]));
  bot.callbackQuery(new RegExp(`^cvadm:atg:${ID}$`), async (ctx) => {
    const updated = await CloudCredentialModel.findByIdAndUpdate(ctx.match[1], [{ $set: { enabled: { $not: "$enabled" } } }], { new: true }).lean();
    if (updated) await audit(ctx, "CLOUD_KEY_TOGGLED", "cloud_credential", ctx.match[1]!, { enabled: updated.enabled });
    await showAccount(ctx, ctx.match[1]!);
  });
  bot.callbackQuery(new RegExp(`^cvadm:adel:${ID}$`), (ctx) => show(ctx, "🗑️ Hapus API key ini dari bot? Server di provider tidak ikut terhapus.", new InlineKeyboard().text("Ya, hapus", "cvadm:adelok:" + ctx.match[1]).text("Batal", "cvadm:a:" + ctx.match[1])));
  bot.callbackQuery(new RegExp(`^cvadm:adelok:${ID}$`), async (ctx) => {
    const deleted = await deleteCredential(ctx.match[1]!);
    if (deleted) await audit(ctx, "CLOUD_KEY_DELETED", "cloud_credential", ctx.match[1]!);
    await show(ctx, deleted ? "✅ API key dihapus." : "⚠️ Key ini masih dipakai server pembeli, jadi belum bisa dihapus. Matikan saja supaya tidak dipakai untuk order baru.", back("API Key", "cvadm:acc"));
  });

  // Products
  bot.callbackQuery("cvadm:prod", async (ctx) => {
    const kb = new InlineKeyboard();
    for (const plan of await CloudPlanModel.find().sort({ provider: 1, monthlyUsd: 1 }).limit(80).lean()) kb.text(`${plan.isActive ? "🟢" : "🔴"} ${plan.provider === "linode" ? "LN" : "DO"} · ${formatSpec(plan)}`, "cvadm:plan:" + String(plan._id)).row();
    kb.text("➕ Dari DigitalOcean", "cvadm:sz:digitalocean:0").text("➕ Dari Linode", "cvadm:sz:linode:0").row().text("⬅️ Cloud VPS", "cvadm:home");
    await show(ctx, "📦 <b>PRODUK CLOUD VPS</b>\n\nPilih produk untuk diatur, atau tambah spek baru.", kb);
  });
  bot.callbackQuery(/^cvadm:sz:(digitalocean|linode):(\d{1,3})$/, async (ctx) => {
    const provider = ctx.match[1] as CloudProviderName, page = Number(ctx.match[2]);
    try {
      const { sizes } = await catalog(provider);
      const kb = new InlineKeyboard();
      for (const size of sizes.slice(page * PAGE, (page + 1) * PAGE)) kb.text(`$${size.monthlyUsd}/bln · ${formatSpec(size)} · ${size.slug}`.slice(0, 64), `cvadm:pk:${provider === "linode" ? "l" : "d"}:${size.slug}`).row();
      if (page) kb.text("‹ Prev", `cvadm:sz:${provider}:${page - 1}`);
      if ((page + 1) * PAGE < sizes.length) kb.text("Next ›", `cvadm:sz:${provider}:${page + 1}`);
      await show(ctx, `📦 <b>SPEK ${PROVIDER_LABELS[provider]}</b>\n\nHarga di tombol adalah modal dari provider. Halaman ${page + 1}/${Math.max(1, Math.ceil(sizes.length / PAGE))}`, kb.row().text("⬅️ Produk", "cvadm:prod"));
    } catch (error: unknown) { await fail(ctx, error, "cvadm:prod"); }
  });
  bot.callbackQuery(/^cvadm:pk:([dl]):([\w.-]{1,48})$/, async (ctx) => {
    const provider: CloudProviderName = ctx.match[1] === "l" ? "linode" : "digitalocean";
    try {
      const data = await catalog(provider);
      const size = data.sizes.find((item) => item.slug === ctx.match[2]);
      if (!size) throw new Error("Spek ini sudah tidak tersedia.");
      const plan = await CloudPlanModel.findOneAndUpdate({ provider, size: size.slug }, {
        $setOnInsert: { vcpus: size.vcpus, memoryMb: size.memoryMb, diskGb: size.diskGb, regions: regionsFor(data, size.slug), windowsEnabled: provider === "digitalocean" }, $set: { monthlyUsd: size.monthlyUsd },
      }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
      await audit(ctx, "CLOUD_PLAN_ADDED", "cloud_plan", String(plan._id), { provider, size: size.slug });
      await showPlan(ctx, String(plan._id));
    } catch (error: unknown) { await fail(ctx, error, "cvadm:prod"); }
  });
  bot.callbackQuery(new RegExp(`^cvadm:plan:${ID}$`), (ctx) => showPlan(ctx, ctx.match[1]!));
  bot.callbackQuery(new RegExp(`^cvadm:pr:${ID}$`), (ctx) => ask(ctx, { type: "cloud_prices", planId: ctx.match[1]! }, "💰 Kirim durasi dan harga. Satu baris per pilihan:\n<code>hari:harga</code>\n\nContoh:\n<code>1:10000\n7:50000\n30:150000</code>\n\nGaransi diatur di Kategori Garansi. Daftar lama akan diganti.", "cvadm:plan:" + ctx.match[1]));
  bot.callbackQuery(new RegExp(`^cvadm:wt:${ID}$`), async (ctx) => {
    const plan = await CloudPlanModel.findByIdAndUpdate(ctx.match[1], [{ $set: { windowsEnabled: { $not: "$windowsEnabled" } } }], { new: true }).lean();
    if (plan) await audit(ctx, "CLOUD_PLAN_WINDOWS_TOGGLED", "cloud_plan", ctx.match[1]!, { enabled: plan.windowsEnabled });
    await showPlan(ctx, ctx.match[1]!);
  });
  bot.callbackQuery(new RegExp(`^cvadm:wf:${ID}$`), (ctx) => ask(ctx, { type: "cloud_winfee", planId: ctx.match[1]! }, "🪟 Kirim biaya tambahan untuk Windows dalam Rupiah. Kirim 0 kalau gratis.", "cvadm:plan:" + ctx.match[1]));
  bot.callbackQuery(new RegExp(`^cvadm:rg:${ID}$`), (ctx) => showRegions(ctx, ctx.match[1]!));
  bot.callbackQuery(new RegExp(`^cvadm:rt:${ID}:([a-z\\d-]{1,28})$`), async (ctx) => {
    const id = ctx.match[1]!, slug = ctx.match[2]!;
    const removed = await CloudPlanModel.updateOne({ _id: id, "regions.slug": slug }, { $pull: { regions: { slug } } });
    if (!removed.modifiedCount) {
      const plan = await CloudPlanModel.findById(id).lean();
      const region = plan && regionsFor(await catalog(plan.provider), plan.size).find((item) => item.slug === slug);
      if (region) await CloudPlanModel.updateOne({ _id: id, "regions.slug": { $ne: slug } }, { $push: { regions: region } });
    }
    // Selling a plan without any region would only lead buyers to a dead end.
    await CloudPlanModel.updateOne({ _id: id, regions: { $size: 0 } }, { $set: { isActive: false } });
    await showRegions(ctx, id);
  });
  bot.callbackQuery(new RegExp(`^cvadm:ptg:${ID}$`), async (ctx) => {
    const id = ctx.match[1]!;
    const plan = await CloudPlanModel.findById(id).lean();
    if (!plan) return showPlan(ctx, id);
    if (!plan.isActive && (!plan.prices.length || !plan.regions.length)) return show(ctx, "⚠️ Isi durasi & harga dan pilih minimal 1 region dulu.", back("Produk", "cvadm:plan:" + id));
    await CloudPlanModel.updateOne({ _id: id }, { $set: { isActive: !plan.isActive } });
    await audit(ctx, "CLOUD_PLAN_TOGGLED", "cloud_plan", id, { active: !plan.isActive });
    await showPlan(ctx, id);
  });
  bot.callbackQuery(new RegExp(`^cvadm:pdel:${ID}$`), (ctx) => show(ctx, "🗑️ Hapus produk ini? Order yang sudah jalan tidak terpengaruh.", new InlineKeyboard().text("Ya, hapus", "cvadm:pdelok:" + ctx.match[1]).text("Batal", "cvadm:plan:" + ctx.match[1])));
  bot.callbackQuery(new RegExp(`^cvadm:pdelok:${ID}$`), async (ctx) => {
    await CloudPlanModel.deleteOne({ _id: ctx.match[1] });
    await audit(ctx, "CLOUD_PLAN_DELETED", "cloud_plan", ctx.match[1]!);
    await show(ctx, "✅ Produk dihapus.", back("Produk", "cvadm:prod"));
  });

  // Orders
  bot.callbackQuery(/^cvadm:ord:(\d{1,5})$/, async (ctx) => {
    const page = Math.max(1, Number(ctx.match[1]));
    const filter = { status: { $nin: ["PENDING_PAYMENT", "CANCELLED"] } };
    const [total, orders] = await Promise.all([CloudOrderModel.countDocuments(filter), CloudOrderModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * PAGE).limit(PAGE).lean()]);
    const kb = new InlineKeyboard();
    for (const order of orders) kb.text(`${order.orderNumber} · ${order.status}${order.status === "ACTIVE" ? " · " + formatTimeLeft(new Date(), order.expiresAt!) : ""}`, "cvadm:o:" + String(order._id)).row();
    if (page > 1) kb.text("‹ Prev", "cvadm:ord:" + (page - 1));
    if (page * PAGE < total) kb.text("Next ›", "cvadm:ord:" + (page + 1));
    await show(ctx, `🧾 <b>PESANAN CLOUD VPS</b>\n\nTotal: ${total}`, kb.row().text("⬅️ Cloud VPS", "cvadm:home"));
  });
  bot.callbackQuery(new RegExp(`^cvadm:o:${ID}$`), (ctx) => showOrder(ctx, ctx.match[1]!));
  bot.callbackQuery(new RegExp(`^cvadm:retry:${ID}$`), async (ctx) => {
    const server = await CloudServerModel.findById(ctx.match[1]).select("orderId").lean();
    if (!server) return showHome(ctx);
    try {
      if (await retryReviewedServer(ctx.match[1]!, deps)) await audit(ctx, "CLOUD_SERVER_RETRIED", "cloud_server", ctx.match[1]!);
      await showOrder(ctx, String(server.orderId));
    } catch (error: unknown) { await fail(ctx, error, "cvadm:o:" + String(server.orderId)); }
  });
  bot.callbackQuery(new RegExp(`^cvadm:gone:${ID}$`), async (ctx) => {
    const server = await markDeletedManually(ctx.match[1]!);
    if (!server) return showHome(ctx);
    await audit(ctx, "CLOUD_SERVER_MARKED_DELETED", "cloud_server", ctx.match[1]!);
    await showOrder(ctx, String(server.orderId));
  });
  bot.callbackQuery(new RegExp(`^cvadm:rb:${ID}$`), async (ctx) => {
    const server = await CloudServerModel.findById(ctx.match[1]).lean();
    if (!server) return show(ctx, "Server tidak ditemukan.", back("Pesanan", "cvadm:ord:1"));
    await show(
      ctx,
      `🔄 <b>Restart VPS</b> <code>${escapeHtml(server.name)}</code> (IP <code>${escapeHtml(server.ip ?? "-")}</code>)?\n\nKoneksi SSH/RDP buyer akan terputus sementara saat server dimuat ulang.`,
      new InlineKeyboard().text("Ya, restart", "cvadm:rbok:" + ctx.match[1]).text("Batal", "cvadm:o:" + String(server.orderId)),
    );
  });
  bot.callbackQuery(new RegExp(`^cvadm:rbok:${ID}$`), async (ctx) => {
    const server = await CloudServerModel.findById(ctx.match[1]).select("orderId").lean();
    if (!server) return show(ctx, "Server tidak ditemukan.", back("Pesanan", "cvadm:ord:1"));
    try {
      const result = await rebootCloudServer(ctx.match[1]!, deps);
      await audit(ctx, "CLOUD_SERVER_REBOOTED", "cloud_server", String(result.server._id), { orderId: String(result.server.orderId), action: result.action });
      await show(
        ctx,
        `✅ Perintah ${result.action === "power_on" ? "menyalakan" : "restart"} dikirim ke <code>${escapeHtml(result.server.name)}</code> (IP <code>${escapeHtml(result.server.ip ?? "-")}</code>).\n\nTunggu 1–2 menit sampai server kembali aktif.`,
        back("Detail Pesanan", "cvadm:o:" + String(result.server.orderId)),
      );
    } catch (error: unknown) {
      await fail(ctx, error, "cvadm:o:" + String(server.orderId));
    }
  });
  bot.callbackQuery(new RegExp(`^cvadm:rf:${ID}$`), async (ctx) => {
    const order = await CloudOrderModel.findById(ctx.match[1]).lean();
    if (order) await show(ctx, `💸 Refund penuh <b>${rupiah(order.price)}</b> ke saldo buyer dan <b>hapus permanen</b> server order <code>${order.orderNumber}</code>?`, new InlineKeyboard().text("Ya, refund & hapus", "cvadm:rfok:" + ctx.match[1]).row().text("Batal", "cvadm:o:" + ctx.match[1]));
  });
  bot.callbackQuery(new RegExp(`^cvadm:rfok:${ID}$`), async (ctx) => {
    const order = await refundCloudOrder(ctx.match[1]!, "Refund oleh admin");
    if (order) {
      await audit(ctx, "CLOUD_ORDER_REFUNDED", "cloud_order", ctx.match[1]!, { amount: order.price });
      await deps.notify(order.telegramId, `💸 Order <code>${order.orderNumber}</code> direfund admin. ${rupiah(order.price)} masuk ke saldo kamu dan servernya dihapus.`);
    }
    await showOrder(ctx, ctx.match[1]!);
  });
  bot.callbackQuery(new RegExp(`^cvadm:tm:${ID}$`), async (ctx) => {
    const order = await CloudOrderModel.findById(ctx.match[1]).lean();
    if (order) await show(ctx, `🚫 <b>Hapus permanen</b> server order <code>${order.orderNumber}</code> karena melanggar TOS?\n\nBuyer <b>tidak</b> dapat refund ${rupiah(order.price)} dan langsung diberi tahu alasannya. Ini tidak bisa dibatalkan.`, new InlineKeyboard().text("Ya, hapus tanpa refund", "cvadm:tmok:" + ctx.match[1]).row().text("Batal", "cvadm:o:" + ctx.match[1]));
  });
  bot.callbackQuery(new RegExp(`^cvadm:tmok:${ID}$`), async (ctx) => {
    const order = await terminateCloudOrder(ctx.match[1]!, "Dihapus admin tanpa refund: melanggar TOS");
    if (order) {
      await audit(ctx, "CLOUD_ORDER_TERMINATED", "cloud_order", ctx.match[1]!, { amount: order.price });
      await deps.notify(order.telegramId, `🚫 VPS order <code>${order.orderNumber}</code> dihapus admin karena melanggar Ketentuan Layanan (TOS). Sesuai ketentuan, dana tidak dikembalikan.`);
    }
    await showOrder(ctx, ctx.match[1]!);
  });
  bot.callbackQuery("cvadm:traffic", async (ctx) => {
    const servers = (await CloudServerModel.find({ status: "READY" }).lean()).sort((a, b) => b.trafficInBytes + b.trafficOutBytes - a.trafficInBytes - a.trafficOutBytes);
    const kb = new InlineKeyboard();
    for (const server of servers.slice(0, 10)) kb.text(`${server.name} · ${formatBytes(server.trafficInBytes + server.trafficOutBytes)}`, "cvadm:o:" + String(server.orderId)).row();
    await show(ctx, "📈 <b>TRAFFIC VPS</b>\n\n10 pemakaian terbesar. DigitalOcean dihitung dari grafik monitoring sejak VPS aktif (perkiraan). Linode adalah pemakaian bulan ini.\nBot hanya memantau, tidak mematikan VPS.", kb.text("⬅️ Cloud VPS", "cvadm:home"));
  });

  // Warranty
  bot.callbackQuery("cvadm:claims", async (ctx) => {
    const claims = await CloudClaimModel.find({ open: true }).sort({ createdAt: 1 }).limit(20).lean();
    const kb = new InlineKeyboard();
    for (const claim of claims) kb.text(`${claim.status} · ${claim.telegramId}`, "cvadm:claim:" + String(claim._id)).row();
    await show(ctx, claims.length ? "🛡️ <b>KLAIM TERBUKA</b>" : "🛡️ Tidak ada klaim terbuka.", kb.text("⬅️ Cloud VPS", "cvadm:home"));
  });
  async function showClaim(ctx: AdminContext, id: string): Promise<void> {
    const claim = await CloudClaimModel.findById(id).lean();
    if (!claim) return show(ctx, "Klaim tidak ditemukan.", back("Klaim", "cvadm:claims"));
    const kb = new InlineKeyboard();
    if (claim.open && claim.status === "NEEDS_ADMIN") kb.text("✅ Beri VPS Baru", "cvadm:cok:" + id);
    if (claim.open && ["NEEDS_ADMIN", "OFFERED"].includes(claim.status)) kb.text("❌ Tolak", "cvadm:cno:" + id).row();
    await show(ctx, [`🛡️ <b>KLAIM GARANSI</b> · ${claim.status}`, `Buyer: <code>${claim.telegramId}</code>`, `Dibuat: ${formatDate(claim.createdAt)}`, `Akses dari bot: ${claim.access || "-"}`, `Status provider: ${claim.providerState || "-"}`, claim.note ? `Catatan: ${escapeHtml(claim.note)}` : ""].filter(Boolean).join("\n"),
      kb.text("🧾 Buka Pesanan", "cvadm:o:" + String(claim.orderId)).text("⬅️ Klaim", "cvadm:claims"));
  }
  bot.callbackQuery(new RegExp(`^cvadm:claim:${ID}$`), (ctx) => showClaim(ctx, ctx.match[1]!));
  bot.callbackQuery(new RegExp(`^cvadm:c(ok|no):${ID}$`), async (ctx) => {
    const approve = ctx.match[1] === "ok", id = ctx.match[2]!;
    if (await resolveClaimByAdmin(id, approve, String(ctx.from.id), deps)) await audit(ctx, approve ? "CLOUD_CLAIM_APPROVED" : "CLOUD_CLAIM_REJECTED", "cloud_claim", id);
    await showClaim(ctx, id);
  });

  bot.on("message:text", async (ctx, next) => {
    const action = ctx.session.adminAction;
    if (!action?.type.startsWith("cloud_") || ctx.chat.type !== "private") return next();
    await adminOnly(ctx, () => handleInput(ctx, action as CloudAdminAction, ctx.message.text.trim()));
  });

  async function handleInput(ctx: AdminContext, action: CloudAdminAction, input: string): Promise<void> {
    if (action.type === "cloud_key") {
      await ctx.deleteMessage().catch(() => undefined);
      if (!/^[\w.-]{20,200}$/.test(input)) return void await ctx.reply("Format API key tidak sesuai. Kirim ulang key-nya saja tanpa teks lain.");
      ctx.session.adminAction = undefined;
      try {
        const credential = await addCredential(deps, { provider: action.provider, label: "", token: input });
        catalogs.delete(action.provider);
        await audit(ctx, "CLOUD_KEY_SAVED", "cloud_credential", String(credential._id), { provider: action.provider });
        await ctx.reply("✅ API key valid dan tersimpan.");
        await showAccount(ctx, String(credential._id));
      } catch (error: unknown) {
        if (!(error instanceof CloudProviderError)) throw error;
        await ctx.reply("❌ " + error.message, { reply_markup: back("API Key", "cvadm:acc") });
      }
      return;
    }
    if (action.type === "cloud_tos") {
      if (input.length > MAX_TOS_LENGTH) return void await ctx.reply(`Teksnya ${input.length} karakter, maksimal ${MAX_TOS_LENGTH}. Kirim versi yang lebih pendek.`);
      ctx.session.adminAction = undefined;
      await saveCloudTos(input);
      await audit(ctx, "CLOUD_TOS_UPDATED", "bot_config", "cloud_tos", { length: input.length });
      await ctx.reply("✅ TOS disimpan.");
      return showTos(ctx);
    }
    if (action.type === "cloud_warranty") {
      const parsed = parseWarrantyInput(input);
      if (!parsed.ok) return void await ctx.reply("⚠️ " + parsed.error, { parse_mode: "HTML" });
      ctx.session.adminAction = undefined;
      const id = action.warrantyId ?? String((await CloudWarrantyModel.create(parsed.value))._id);
      if (action.warrantyId && (await CloudWarrantyModel.updateOne({ _id: id }, { $set: parsed.value })).matchedCount === 0) return show(ctx, "Kategori tidak ditemukan.", back("Kategori Garansi", "cvadm:wcl"));
      await audit(ctx, action.warrantyId ? "CLOUD_WARRANTY_UPDATED" : "CLOUD_WARRANTY_CREATED", "cloud_warranty", id, { days: parsed.value.fullTerm ? "full" : parsed.value.days, maxClaims: parsed.value.maxClaims, fee: parsed.value.fee });
      return showWarranty(ctx, id);
    }
    if (action.type === "cloud_limit") {
      const limit = input === "-" ? null : /^\d{1,5}$/.test(input) ? Number(input) : undefined;
      if (limit === undefined) return void await ctx.reply("Kirim angka, atau - untuk mengosongkan.");
      ctx.session.adminAction = undefined;
      await CloudCredentialModel.updateOne({ _id: action.credentialId }, { $set: { manualLimit: limit } });
      await audit(ctx, "CLOUD_LIMIT_SET", "cloud_credential", action.credentialId, { limit: limit ?? "none" });
      return showAccount(ctx, action.credentialId);
    }
    let change: Record<string, unknown>;
    if (action.type === "cloud_prices") {
      const parsed = parsePriceInput(input);
      if (!parsed.ok) return void await ctx.reply("⚠️ " + parsed.error);
      change = { prices: parsed.prices };
    } else {
      const value = /^\d{1,9}$/.test(input) ? Number(input) : NaN;
      if (Number.isNaN(value)) return void await ctx.reply("Kirim angka Rupiah tanpa titik.");
      change = { windowsFee: value };
    }
    ctx.session.adminAction = undefined;
    await CloudPlanModel.updateOne({ _id: action.planId }, { $set: change });
    await audit(ctx, "CLOUD_PLAN_UPDATED", "cloud_plan", action.planId, { field: Object.keys(change)[0]! });
    await showPlan(ctx, action.planId);
  }
}
