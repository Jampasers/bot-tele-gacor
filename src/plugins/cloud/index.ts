import { randomUUID } from "node:crypto";
import { InlineKeyboard, InputFile, type Bot } from "grammy";
import { hasCapacity } from "../../cloud/credentials.js";
import { openRegions } from "../../cloud/availability.js";
import type { CloudDeps } from "../../cloud/deps.js";
import { escapeHtml, formatCredentials, formatDate, formatOrderSummary, formatSpec, rupiah } from "../../cloud/messages.js";
import { applyCloudSettlement, cancelUnpaidCloudOrder, createBalanceOrder, createQrisOrder, draftTotal, type CloudDraft } from "../../cloud/orders.js";
import { stageLabel } from "../../cloud/progress.js";
import { canClaim, describeWarranty, formatBytes, formatTimeLeft, warrantyFits } from "../../cloud/rules.js";
import { acceptCloudTos, getCloudTos, hasAcceptedTos } from "../../cloud/tos.js";
import { PROVIDER_LABELS } from "../../cloud/types.js";
import { acceptReplacement, openClaim } from "../../cloud/warranty.js";
import { PaymentModel, UserModel } from "../../database/models/index.js";
import { CloudClaimModel, CloudOrderModel, CloudPlanModel, CloudServerModel, CloudWarrantyModel, type CloudOrderRecord, type CloudWarrantyRecord } from "../../models/Cloud.js";
import type { AdminContext } from "../../modules/admin/panel.js";
import type { DynamicGoBizGateway } from "../../modules/payments/settings.js";
import { activePlan, osChoices, show } from "./shared.js";

/** Choices made so far. The nonce ties the pay button to the exact summary the buyer saw. */
export interface CloudSelection {
  planId?: string;
  days?: number;
  /** A category id, or "none" when no category could be offered. */
  warrantyId?: string;
  claimId?: string;
  osButton?: string;
  region?: string;
  chrome?: boolean;
  nonce?: string;
  total?: number;
}

const ORDER_LABELS: Partial<Record<CloudOrderRecord["status"], string>> = {
  PAID: "⏳ Sedang dibuat", REVIEW: "🔎 Dicek admin", ACTIVE: "🟢 Aktif", DELETING: "⌛ Sedang dihapus",
};
const home = (): InlineKeyboard => new InlineKeyboard().text("☁️ Beli VPS/RDP", "cv:menu").text("🗄️ VPS Saya", "cv:my");
const EXPIRED_TEXT = "Pilihan ini sudah tidak berlaku. Mulai lagi dari menu.";

type Gateway = Pick<DynamicGoBizGateway, "getActiveMerchantId" | "createInvoice" | "getPaymentStatus">;

async function warrantyChoices(days: number): Promise<CloudWarrantyRecord[]> {
  return (await CloudWarrantyModel.find({ isActive: true }).sort({ fee: 1, days: 1, _id: 1 }).limit(20).lean()).filter((item) => warrantyFits(item, days));
}

/** The category behind the selection as it stands now. Undefined when the choice is no longer valid. */
async function chosenWarranty(days: number, warrantyId: string | undefined): Promise<CloudWarrantyRecord | null | undefined> {
  const choices = await warrantyChoices(days);
  if (!choices.length) return warrantyId === "none" ? null : undefined;
  return choices.find((item) => String(item._id) === warrantyId);
}

/** True when the buyer still has to agree to the current terms, which are then on screen. */
async function askTos(ctx: AdminContext): Promise<boolean> {
  const tos = await getCloudTos();
  if (await hasAcceptedTos(String(ctx.from?.id), tos.version)) return false;
  await show(ctx, "📜 <b>KETENTUAN LAYANAN (TOS)</b>\n━━━━━━━━━━━━━━━━━━━━\n\n" + escapeHtml(tos.text) + "\n\n<b>Setujui ketentuan ini dulu untuk membeli VPS/RDP.</b>",
    new InlineKeyboard().text("✅ Saya Setuju", "cv:tos:" + tos.version).row().text("❌ Tidak Setuju", "main-menu"));
  return true;
}

export async function showCloudCatalog(ctx: AdminContext): Promise<void> {
  ctx.session.cloud = undefined;
  if (await askTos(ctx)) return;
  const plans = (await CloudPlanModel.find({ isActive: true }).lean()).filter((plan) => plan.prices.length)
    .sort((a, b) => a.prices[0]!.price - b.prices[0]!.price);
  const kb = new InlineKeyboard();
  for (const plan of plans.slice(0, 40)) {
    kb.text(`${formatSpec(plan)} · mulai ${rupiah(Math.min(...plan.prices.map((item) => item.price)))}`, "cv:p:" + String(plan._id)).row();
  }
  kb.text("🗄️ VPS Saya", "cv:my").text("🏠 Menu Utama", "main-menu");
  await show(ctx, plans.length
    ? "☁️ <b>BELI VPS / RDP</b>\n━━━━━━━━━━━━━━━━━━━━\n\nServer dibuat otomatis setelah pembayaran. Pilih spek:"
    : "☁️ <b>BELI VPS / RDP</b>\n\nBelum ada paket yang dijual.", kb);
}

export async function showMyServers(ctx: AdminContext): Promise<void> {
  const orders = await CloudOrderModel.find({ telegramId: String(ctx.from?.id), status: { $in: ["PAID", "REVIEW", "ACTIVE", "DELETING"] } }).sort({ createdAt: -1 }).limit(30).lean();
  const kb = new InlineKeyboard();
  for (const order of orders) {
    const state = order.status === "ACTIVE" ? "🟢 " + formatTimeLeft(new Date(), order.expiresAt!) : ORDER_LABELS[order.status];
    kb.text(`${order.osName.slice(0, 24)} · ${state}`, "cv:o:" + String(order._id)).row();
  }
  kb.text("☁️ Beli VPS/RDP", "cv:menu").text("🏠 Menu Utama", "main-menu");
  await show(ctx, orders.length ? "🗄️ <b>VPS SAYA</b>\n\nPilih VPS untuk lihat detail:" : "🗄️ <b>VPS SAYA</b>\n\nKamu belum punya VPS aktif.", kb);
}

async function showOrder(ctx: AdminContext, orderId: string): Promise<void> {
  const order = await CloudOrderModel.findOne({ _id: orderId, telegramId: String(ctx.from?.id) }).lean();
  if (!order) return show(ctx, "VPS tidak ditemukan.", home());
  const [server, claim] = await Promise.all([
    order.currentServerId ? CloudServerModel.findById(order.currentServerId).lean() : null,
    CloudClaimModel.findOne({ orderId: order._id, open: true }).lean(),
  ]);
  const lines = ["🗄️ <b>DETAIL VPS</b>", "", formatOrderSummary(order), `📌 Status: ${ORDER_LABELS[order.status] ?? order.status}`];
  const kb = new InlineKeyboard();
  if (order.status === "PAID") {
    const building = await CloudServerModel.findOne({ orderId: order._id }).sort({ sequence: -1 }).select("stage").lean();
    lines.push(`⏳ Tahap: ${stageLabel(building?.stage)}`);
  }
  if (order.status === "ACTIVE" && server) {
    lines.push(`🌐 IP: <code>${server.ip ?? "-"}</code>`, `📅 Berakhir: <b>${formatDate(order.expiresAt!)}</b> (${formatTimeLeft(new Date(), order.expiresAt!)} lagi)`);
    if (server.trafficAt) lines.push(`📈 Traffic: ↓ ${formatBytes(server.trafficInBytes)} · ↑ ${formatBytes(server.trafficOutBytes)}`);
    lines.push(order.warrantyUntil
      ? `🛡️ Garansi: ${order.warrantyUntil.getTime() > Date.now() ? "sampai " + formatDate(order.warrantyUntil) : "sudah habis"} · sisa klaim ${Math.max(0, order.maxClaims - order.replacements)}x`
      : "🛡️ Tanpa garansi");
    kb.text("🔑 Lihat Login", "cv:cr:" + orderId);
    if (claim?.status === "OFFERED") kb.text("🔁 Buat VPS Baru", "cv:rp:" + String(claim._id));
    else if (claim) lines.push("", "🛡️ Klaim garansi sedang diproses.");
    else if (canClaim({ ...order, warrantyUntil: order.warrantyUntil, lastClaimAt: null, now: new Date() }).ok) kb.text("🛡️ Tidak Bisa Diakses", "cv:cl:" + orderId);
    kb.row();
  }
  kb.text("🔄 Refresh", "cv:o:" + orderId).text("⬅️ VPS Saya", "cv:my");
  await show(ctx, lines.join("\n"), kb);
}

/** The spec behind the current selection: a plan being bought, or the order behind a warranty claim. */
async function selectionSpec(ctx: AdminContext): Promise<{ spec: Parameters<typeof osChoices>[0] & { size: string }; family?: "linux" | "windows"; regions: { slug: string; name: string }[]; order?: CloudOrderRecord } | null> {
  const selection = ctx.session.cloud;
  if (selection?.claimId) {
    const claim = await CloudClaimModel.findOne({ _id: selection.claimId, telegramId: String(ctx.from?.id), open: true, status: "OFFERED" }).lean();
    const order = claim && await CloudOrderModel.findOne({ _id: claim.orderId, status: "ACTIVE" }).lean();
    if (!order) return null;
    const plan = await CloudPlanModel.findById(order.planId).lean();
    const regions = plan?.regions.length ? plan.regions : [{ slug: order.region, name: order.regionName || order.region }];
    return { spec: order, family: order.osFamily, regions, order };
  }
  const plan = selection?.planId ? await activePlan(selection.planId) : null;
  return plan && selection?.days ? { spec: plan, regions: plan.regions } : null;
}

async function showOs(ctx: AdminContext): Promise<void> {
  const current = await selectionSpec(ctx);
  if (!current) return show(ctx, EXPIRED_TEXT, home());
  const choices = await osChoices(current.spec, current.family);
  const kb = new InlineKeyboard();
  for (const choice of choices.slice(0, 60)) kb.text((choice.osFamily === "windows" ? "🪟 " : "🐧 ") + choice.osName.slice(0, 50), "cv:os:" + choice.button).row();
  kb.text("⬅️ Batal", "cv:menu");
  await show(ctx, choices.length ? "🖥️ <b>Pilih OS</b>\n\n🐧 Linux siap dalam beberapa menit.\n🪟 Windows (RDP) butuh waktu lebih lama karena dipasang dulu." : "OS untuk spek ini sedang tidak tersedia. Hubungi admin.", kb);
}

async function showSummary(ctx: AdminContext): Promise<void> {
  const selection = ctx.session.cloud;
  const current = await selectionSpec(ctx);
  const os = current && (await osChoices(current.spec, current.family)).find((item) => item.button === selection?.osButton);
  const region = current?.regions.find((item) => item.slug === selection?.region);
  if (!selection || !current || !os || !region) return show(ctx, EXPIRED_TEXT, home());
  selection.nonce = randomUUID();
  const windows = os.osFamily === "windows";
  const chrome = windows && (selection.chrome ?? current.order?.installChrome ?? false);
  selection.chrome = chrome;
  const kb = new InlineKeyboard();
  if (windows) kb.text(chrome ? "✅ Chrome (Gratis)" : "➕ Chrome (Gratis)", "cv:chr").row();
  const common = [`☁️ ${PROVIDER_LABELS[current.spec.provider]} · ${formatSpec(current.spec)}`, `🖥️ OS: ${escapeHtml(os.osName)}`, ...(windows ? [`🌐 Google Chrome: ${chrome ? "dipasang" : "tidak dipasang"}`] : []), `📍 Region: ${escapeHtml(region.name)}`];
  if (current.order) {
    return show(ctx, ["🔁 <b>VPS PENGGANTI</b>", "", ...common, `📅 Tetap berakhir: <b>${formatDate(current.order.expiresAt!)}</b>`, "", "⚠️ Data di VPS lama akan hilang. Ini memakai 1 jatah klaim garansi."].join("\n"),
      kb.text("✅ Buat Sekarang", "cv:go:" + selection.nonce).row().text("⬅️ Batal", "cv:my"));
  }
  const plan = (await activePlan(selection.planId))!;
  const price = plan.prices.find((item) => item.days === selection.days);
  const warranty = price && await chosenWarranty(price.days, selection.warrantyId);
  if (!price || warranty === undefined) return show(ctx, EXPIRED_TEXT, home());
  selection.total = draftTotal(plan, price.days, os.osFamily, warranty?.fee ?? 0);
  const user = await UserModel.findOne({ telegramId: String(ctx.from?.id) }).select("balance").lean();
  await show(ctx, [
    "🧾 <b>KONFIRMASI PESANAN</b>", "━━━━━━━━━━━━━━━━━━━━", "", ...common, `⏱️ Durasi: ${price.days} hari, dihitung sejak VPS siap`,
    warranty ? `🛡️ Garansi: ${escapeHtml(warranty.name)} (${describeWarranty(warranty)})` : "🛡️ Tanpa garansi",
    ...(os.osFamily === "windows" && plan.windowsFee ? [`🪟 Biaya Windows: ${rupiah(plan.windowsFee)}`] : []),
    ...(warranty?.fee ? [`🛡️ Biaya garansi: ${rupiah(warranty.fee)}`] : []),
    "", `💰 Total: <b>${rupiah(selection.total)}</b>`, `👛 Saldo: ${rupiah(user?.balance ?? 0)}`, "",
    "⚠️ Tidak bisa diperpanjang. Saat masa aktif habis, server dan datanya dihapus permanen.",
  ].join("\n"), kb.text("👛 Bayar Saldo", "cv:pay:" + selection.nonce).text("📱 Bayar QRIS", "cv:qr:" + selection.nonce).row().text("⬅️ Batal", "cv:menu"));
}

/** Rebuilds the order from current data and refuses when anything differs from the summary on screen. */
async function confirmedDraft(ctx: AdminContext, nonce: string): Promise<CloudDraft | null> {
  const selection = ctx.session.cloud;
  if (!selection || selection.nonce !== nonce || selection.claimId || !selection.days) return null;
  const plan = await activePlan(selection.planId);
  const os = plan && (await osChoices(plan)).find((item) => item.button === selection.osButton);
  if (!plan || !os || !plan.regions.some((item) => item.slug === selection.region) || !plan.prices.some((item) => item.days === selection.days)) return null;
  const warranty = await chosenWarranty(selection.days, selection.warrantyId);
  if (warranty === undefined || draftTotal(plan, selection.days, os.osFamily, warranty?.fee ?? 0) !== selection.total) return null;
  return { telegramId: String(ctx.from?.id), idempotencyKey: nonce, plan, days: selection.days, region: selection.region!, os: { ...os, installChrome: selection.chrome === true }, warranty };
}

export function registerCloudUser(bot: Bot<AdminContext>, deps: CloudDeps, gateway: Gateway): void {
  // Orders, passwords and invoices belong to one person, so the whole menu is private-chat only.
  bot.callbackQuery(/^cv:/, async (ctx, next) => {
    if (ctx.chat?.type === "private") return next();
    await ctx.answerCallbackQuery({ text: "Buka menu ini di chat pribadi dengan bot.", show_alert: true });
  });
  bot.callbackQuery("cv:menu", async (ctx) => { await ctx.answerCallbackQuery(); await showCloudCatalog(ctx); });
  bot.callbackQuery(/^cv:tos:(\d{1,15})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const version = Number(ctx.match[1]);
    // Terms edited while this message was open are shown again by the catalog instead of being accepted unseen.
    if (version === (await getCloudTos()).version && !(await acceptCloudTos(String(ctx.from.id), version))) return void await ctx.reply("Akun tidak ditemukan. Kirim /start dulu.");
    await showCloudCatalog(ctx);
  });
  bot.callbackQuery("cv:my", async (ctx) => { await ctx.answerCallbackQuery(); await showMyServers(ctx); });
  bot.callbackQuery(/^cv:o:([a-f\d]{24})$/, async (ctx) => { await ctx.answerCallbackQuery(); await showOrder(ctx, ctx.match[1]!); });

  bot.callbackQuery(/^cv:p:([a-f\d]{24})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (await askTos(ctx)) return;
    const plan = await activePlan(ctx.match[1]);
    if (!plan) return show(ctx, EXPIRED_TEXT, home());
    const kb = new InlineKeyboard();
    for (const item of plan.prices) kb.text(`${item.days} hari · ${rupiah(item.price)}`, `cv:d:${String(plan._id)}:${item.days}`).row();
    kb.text("⬅️ Kembali", "cv:menu");
    await show(ctx, `☁️ <b>${PROVIDER_LABELS[plan.provider]}</b>\n${formatSpec(plan)}\n\nPilih durasi:`, kb);
  });
  bot.callbackQuery(/^cv:d:([a-f\d]{24}):(\d{1,3})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (await askTos(ctx)) return;
    const days = Number(ctx.match[2]);
    ctx.session.cloud = { planId: ctx.match[1]!, days };
    const choices = await warrantyChoices(days);
    if (!choices.length) {
      ctx.session.cloud.warrantyId = "none";
      return showOs(ctx);
    }
    const kb = new InlineKeyboard();
    for (const item of choices) kb.text(`🛡️ ${item.name} · ${item.fee ? "+" + rupiah(item.fee) : "gratis"}`, "cv:w:" + String(item._id)).row();
    kb.text("⬅️ Kembali", "cv:p:" + ctx.match[1]);
    await show(ctx, "🛡️ <b>Pilih garansi</b>\n\n" + choices.map((item) => `• <b>${escapeHtml(item.name)}</b>: ${describeWarranty(item)}${item.fee ? ", +" + rupiah(item.fee) : ""}`).join("\n")
      + "\n\nGaransi berlaku kalau server terbukti tidak bisa diakses. Server pengganti tetap berakhir di tanggal yang sama.", kb);
  });
  bot.callbackQuery(/^cv:w:([a-f\d]{24})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const selection = ctx.session.cloud;
    if (!selection?.days || selection.claimId || (await chosenWarranty(selection.days, ctx.match[1])) === undefined) return show(ctx, EXPIRED_TEXT, home());
    selection.warrantyId = ctx.match[1]!;
    await showOs(ctx);
  });
  bot.callbackQuery(/^cv:rp:([a-f\d]{24})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.cloud = { claimId: ctx.match[1]! };
    await showOs(ctx);
  });
  bot.callbackQuery(/^cv:os:([lw]:[a-z\d]{1,30})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const current = await selectionSpec(ctx);
    if (!current || !ctx.session.cloud) return show(ctx, EXPIRED_TEXT, home());
    ctx.session.cloud.osButton = ctx.match[1]!;
    const kb = new InlineKeyboard();
    const regions = await openRegions(deps, current.spec.provider, current.spec.size, current.regions);
    regions.forEach((region, index) => { kb.text("📍 " + region.name, "cv:rg:" + region.slug); if (index % 2) kb.row(); });
    kb.row().text("⬅️ Batal", "cv:menu");
    if (!regions.length) return show(ctx, "😔 <b>Stok sedang habis</b>\n\nSpek ini sedang tidak tersedia di semua lokasi. Coba spek lain atau cek lagi nanti.", kb);
    await show(ctx, "📍 <b>Pilih lokasi server</b>", kb);
  });
  bot.callbackQuery(/^cv:rg:([a-z\d-]{1,40})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (ctx.session.cloud) ctx.session.cloud.region = ctx.match[1]!;
    await showSummary(ctx);
  });

  bot.callbackQuery("cv:chr", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (ctx.session.cloud) ctx.session.cloud.chrome = !ctx.session.cloud.chrome;
    await showSummary(ctx);
  });

  bot.callbackQuery(/^cv:(pay|qr):([a-f\d-]{36})$/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Memproses..." });
    if (await askTos(ctx)) return;
    const draft = await confirmedDraft(ctx, ctx.match[2]!);
    if (!draft) return show(ctx, "Harga atau pilihan sudah berubah, jadi belum ada yang dibayar. Ulangi dari menu.", home());
    if (!(await hasCapacity(draft.plan.provider))) return show(ctx, "😔 Stok server sedang penuh. Belum ada yang dibayar, coba lagi nanti.", home());
    if (ctx.match[1] === "pay") {
      const result = await createBalanceOrder(draft);
      if (!result.ok) {
        if (result.reason === "duplicate") return;
        return show(ctx, result.reason === "insufficient_balance" ? "👛 Saldo kamu belum cukup. Topup dulu atau bayar lewat QRIS." : "Akun tidak ditemukan. Kirim /start dulu.",
          new InlineKeyboard().text("📱 Bayar QRIS", "cv:qr:" + ctx.match[2]).row().text("⬅️ Kembali", "cv:menu"));
      }
      ctx.session.cloud = undefined;
      await show(ctx, "✅ <b>Pembayaran berhasil</b>\n\n" + formatOrderSummary(result.order) + "\n\nServer sedang dibuat. Data login dikirim ke sini begitu siap.", home());
      // The order is already committed; the minute sweep enqueues it again if Redis is unavailable now.
      await deps.enqueueProvision(result.serverId).catch(() => undefined);
      return;
    }
    let result: Awaited<ReturnType<typeof createQrisOrder>>;
    try {
      result = await createQrisOrder(draft, gateway);
    } catch (error: unknown) {
      return void await ctx.reply("❌ Gagal membuat QRIS: " + (error instanceof Error ? error.message : "coba lagi nanti"));
    }
    if (!result.ok) return;
    ctx.session.cloud = undefined;
    await ctx.replyWithPhoto(new InputFile(Buffer.from(result.imageDataUri.split(",")[1] ?? "", "base64"), "qris.png"), {
      caption: ["📱 <b>BAYAR QRIS</b>", "", formatOrderSummary(result.order), "", `💳 Transfer <b>TEPAT</b>: <code>${rupiah(result.amount)}</code>`,
        `<i>Kode unik ${rupiah(result.amount - result.order.price)} masuk ke saldo kamu.</i>`, `⏱ Berlaku sampai ${formatDate(result.expiresAt)}`, "", "Server dibuat otomatis setelah pembayaran masuk."].join("\n"),
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard().text("✅ Saya Sudah Bayar", "cv:chk:" + result.paymentId).row().text("❌ Batal", "cv:cxl:" + result.paymentId),
    });
  });

  bot.callbackQuery(/^cv:chk:([a-f\d]{24})$/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Mengecek pembayaran..." });
    const payment = await PaymentModel.findOne({ _id: ctx.match[1], kind: "CLOUD", telegramId: String(ctx.from.id) }).lean();
    if (!payment) return void await ctx.reply("Invoice tidak ditemukan.");
    if (payment.status === "PAID") return void await ctx.reply("✅ Pembayaran sudah diterima. Cek statusnya di VPS Saya.", { reply_markup: home() });
    if (payment.status !== "PENDING") return void await ctx.reply("Invoice ini sudah tidak aktif.", { reply_markup: home() });
    let settlement: Awaited<ReturnType<Gateway["getPaymentStatus"]>>;
    try {
      settlement = await gateway.getPaymentStatus({ amount: payment.amount, createdAt: payment.createdAt, expiresAt: payment.expiresAt, merchantId: payment.merchantId });
    } catch {
      return void await ctx.reply("⚠️ GoBiz belum bisa dihubungi. Bot tetap mengecek otomatis.");
    }
    if (!settlement) return void await ctx.reply(`⏳ Pembayaran belum terdeteksi. Pastikan nominalnya tepat ${rupiah(payment.amount)}.`);
    const serverId = await applyCloudSettlement({ paymentId: String(payment._id), transactionId: settlement.transactionId, settlement });
    if (serverId) await deps.enqueueProvision(serverId).catch(() => undefined);
    await ctx.reply("✅ Pembayaran diterima. Server sedang dibuat dan data login dikirim ke sini begitu siap.", { reply_markup: home() });
  });
  bot.callbackQuery(/^cv:cxl:([a-f\d]{24})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const cancelled = await cancelUnpaidCloudOrder(ctx.match[1]!, "CANCELLED", String(ctx.from.id));
    await ctx.reply(cancelled ? "❌ Pesanan dibatalkan. Jangan transfer ke QRIS tadi." : "Invoice ini sudah tidak bisa dibatalkan.", { reply_markup: home() });
  });

  bot.callbackQuery(/^cv:cr:([a-f\d]{24})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const order = await CloudOrderModel.findOne({ _id: ctx.match[1], telegramId: String(ctx.from.id), status: "ACTIVE" }).lean();
    const server = order?.currentServerId && await CloudServerModel.findById(order.currentServerId).select("+rootPasswordEncrypted +windowsPasswordEncrypted").lean();
    if (!server) return void await ctx.reply("VPS tidak aktif.");
    await ctx.reply("🔑 <b>DATA LOGIN</b>\n\n" + formatCredentials(server) + "\n\n<i>Ini password awal. Kalau sudah kamu ganti, pakai password barumu.</i>", { parse_mode: "HTML" });
  });
  bot.callbackQuery(/^cv:cl:([a-f\d]{24})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const result = await openClaim(ctx.match[1]!, String(ctx.from.id), deps);
    await ctx.reply(result.ok
      ? "🔎 <b>Klaim diterima, VPS sedang dicek</b>\n\nBot mengetes akses dan status server beberapa kali. Hasilnya dikirim ke sini dalam beberapa menit."
      : "⚠️ " + result.reason, { parse_mode: "HTML" });
  });
  bot.callbackQuery(/^cv:go:([a-f\d-]{36})$/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Memproses..." });
    const selection = ctx.session.cloud;
    const current = selection?.nonce === ctx.match[1] ? await selectionSpec(ctx) : null;
    const os = current?.order && (await osChoices(current.spec, current.family)).find((item) => item.button === selection?.osButton);
    const region = current?.regions.find((item) => item.slug === selection?.region);
    if (!selection?.claimId || !os || !region) return show(ctx, EXPIRED_TEXT, home());
    const accepted = await acceptReplacement(selection.claimId, String(ctx.from.id), { ...os, installChrome: selection.chrome === true, region: region.slug, regionName: region.name }, deps).catch(() => false);
    ctx.session.cloud = undefined;
    await show(ctx, accepted ? "🚀 VPS pengganti sedang dibuat. Data login dikirim ke sini begitu siap." : "Penggantian ini sudah tidak bisa diproses. Cek VPS Saya.", home());
  });
}
