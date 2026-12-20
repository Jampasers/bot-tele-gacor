import { Bot, InlineKeyboard, InputFile, session, type Context } from "grammy";
import crypto from "node:crypto";
import mongoose from "mongoose";
import { loadConfig } from "../config/env.js";
import { UserModel, ProductModel, DigitalStockModel, OrderModel, PaymentModel, FulfillmentModel, AuditLogModel, PromoCodeModel } from "../database/models/index.js";
import { DynamicGoBizGateway } from "../modules/payments/settings.js";
import { allocateUniqueAmount } from "../modules/payments/settlement.js";
import { applySettlement } from "../modules/payments/apply-settlement.js";
import { adminOnly, writeAdminAudit } from "../modules/admin/auth.js";
import { openAdminPanel, registerAdminPanel, type AdminContext, type AdminSession } from "../modules/admin/panel.js";
import { createQueues, createRedisConnection, createQueueConnection } from "../workers/queues/index.js";
import { registerVpsUser, showVpsCatalog } from "../plugins/vps/index.js";
import { registerCloudUser, showCloudCatalog, showMyServers } from "../plugins/cloud/index.js";
import { registerCloudAdmin } from "../plugins/cloudadmin/index.js";
import { createCloudDeps } from "../cloud/runtime.js";
import { registerTopupHandlers, showTopupMenu } from "../plugins/topup/index.js";
import { mainKeyboard } from "./keyboards.js";
import { getTotpForStock } from "../modules/products/totp.js";
import { forceSubMiddleware } from "../middlewares/force-sub.js";
import { getUnitPrice, getAvailableStock, getCart, setCartItem, clearCart, createWarrantyClaim, getCartSummary, calculatePricing, getUserProductOrders, syncLegacyStock, validatePromo, subscribeRestock } from "../modules/products/service.js";

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;");
}

const config = loadConfig();
const telegramBot = new Bot<AdminContext>(config.BOT_TOKEN);
const redis = createRedisConnection(config.REDIS_URL);
const queueRedis = createQueueConnection(config.REDIS_URL);
const queues = createQueues(queueRedis);
const gateway = new DynamicGoBizGateway();

telegramBot.use(session({ initial: (): AdminSession => ({}) }));
telegramBot.use(forceSubMiddleware);

telegramBot.use(async (ctx, next) => {
  if (ctx.callbackQuery) {
    console.log("[telegram:callback]", ctx.callbackQuery.data);
  }
  const user = ctx.from;
  if (!user) return next();
  const syncUser = UserModel.updateOne(
    { telegramId: String(user.id) },
    { $set: { username: user.username, firstName: user.first_name, lastName: user.last_name } },
    { upsert: true, setDefaultsOnInsert: true },
  ).catch((error) => {
    console.error("[telegram:user-sync]", error);
  });
  await next();
  await syncUser;
});

async function showCatalog(ctx: Context, category?: string, page = 0): Promise<void> {
  const normalizedCategory = category?.trim();
  if (!normalizedCategory) {
    const products = await ProductModel.find({ isActive: true }).select("category fulfillmentType stock").lean();
    const categories = [...new Set(products.map((p) => p.category || "Umum"))].sort((a, b) => a.localeCompare(b, "id"));
    const stockCounts = new Map<string, number>();
    const stockRows = await DigitalStockModel.aggregate([{ $match: { status: "AVAILABLE" } }, { $group: { _id: "$productId", count: { $sum: 1 } } }]);
    for (const row of stockRows) stockCounts.set(String(row._id), Number(row.count));
    const keyboard = new InlineKeyboard();
    const cart = ctx.from ? await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean().then((u) => u ? getCartSummary(String(u._id)) : null) : null;
    keyboard.text(`🛒 Keranjang (${cart?.totalQuantity ?? 0})`, "cart:view").row();
    if (!categories.length) {
      keyboard.text("🏠 Menu Utama", "main-menu");
      return void await ctx.reply("🛍️ <b>KATALOG PRODUK DIGITAL</b>\n\n<i>Belum ada produk aktif.</i>", { parse_mode: "HTML", reply_markup: keyboard });
    }
    for (const cat of categories) {
      const list = products.filter((p) => (p.category || "Umum") === cat);
      const stock = list.reduce((sum, p) => sum + (p.fulfillmentType === "CUSTOM" ? 0 : (stockCounts.get(String(p._id)) ?? 0)), 0);
      keyboard.text(`📁 ${escapeHtml(cat)} (${list.length} produk · stok ${stock})`, "catalog:category:" + encodeURIComponent(cat)).row();
    }
    keyboard.text("📜 Riwayat Pesanan", "orders").row().text("🏠 Menu Utama", "main-menu");
    return void await ctx.reply("🛍️ <b>KATALOG PRODUK DIGITAL</b>\n━━━━━━━━━━━━━━━━━━━━\n\nPilih kategori:", { parse_mode: "HTML", reply_markup: keyboard });
  }

  const PAGE_SIZE = 8;
  const safePage = Math.max(0, Math.floor(page));
  const products = await ProductModel.find({ isActive: true, category: normalizedCategory })
    .select("name description price category fulfillmentType deliveryType bulkDiscounts warrantyDuration warrantyUnit")
    .sort({ name: 1 }).lean();
  const visible = products.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const keyboard = new InlineKeyboard();
  keyboard.text("🛒 Keranjang", "cart:view").row();
  if (!products.length) {
    keyboard.text("⬅️ Kategori", "catalog").row().text("🏠 Menu", "main-menu");
    return void await ctx.reply("📁 <b>" + escapeHtml(normalizedCategory) + "</b>\n\n<i>Kategori ini belum memiliki produk aktif.</i>", { parse_mode: "HTML", reply_markup: keyboard });
  }
  for (const p of visible) {
    const availableStock = p.fulfillmentType === "CUSTOM" ? 0 : await getAvailableStock(String(p._id));
    const stock = p.fulfillmentType === "CUSTOM" ? "Create by Order" : String(availableStock);
    const icon = p.fulfillmentType === "CUSTOM" ? "⚡" : availableStock > 0 ? "🟢" : "🔴";
    keyboard.text(`${icon} ${p.name} · Rp${p.price.toLocaleString("id-ID")} · ${stock}`, "product:" + String(p._id)).row();
  }
  const totalPages = Math.ceil(products.length / PAGE_SIZE);
  if (safePage > 0) keyboard.text("⬅️ Prev", `catalog:page:${encodeURIComponent(normalizedCategory)}:${safePage - 1}`);
  if (safePage < totalPages - 1) keyboard.text("Next ➡️", `catalog:page:${encodeURIComponent(normalizedCategory)}:${safePage + 1}`);
  if (safePage > 0 || safePage < totalPages - 1) keyboard.row();
  keyboard.text("⬅️ Kategori", "catalog").text("🏠 Menu", "main-menu");
  await ctx.reply("📁 <b>" + escapeHtml(normalizedCategory) + "</b>\n━━━━━━━━━━━━━━━━━━━━\n\nPilih produk:", { parse_mode: "HTML", reply_markup: keyboard });
}



telegramBot.command("id", async (ctx) => {
  const chat = ctx.chat;
  const from = ctx.from;
  const lines = [
    "🆔 <b>GET ID</b>",
    "━━━━━━━━━━━━━━━━━━━━",
    "",
    `👤 User ID: <code>${from?.id ?? "—"}</code>`,
    `💬 Chat ID: <code>${chat.id}</code>`,
    `📌 Chat Type: <code>${chat.type}</code>`,
  ];

  if ("title" in chat && chat.title) lines.push(`🏷️ Nama: <b>${escapeHtml(chat.title)}</b>`);
  if ("username" in chat && chat.username) lines.push(`🔗 Username: @${escapeHtml(chat.username)}`);
  if (chat.type === "private" && from) {
    lines.push(`👤 Nama: <b>${escapeHtml([from.first_name, from.last_name].filter(Boolean).join(" ") || "—")}</b>`);
    if (from.username) lines.push(`🔗 Username: @${escapeHtml(from.username)}`);
  }

  await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
});


telegramBot.on("channel_post", async (ctx) => {
  const post = ctx.channelPost;
  const text = post.text?.trim() ?? "";
  console.log("[telegram:channel-post]", { chatId: ctx.chat.id, text });

  const command = text.split(/\s+/)[0]?.toLowerCase() ?? "";
  if (command !== "/id" && !command.startsWith("/id@")) return;

  const chat = ctx.chat;
  const lines = [
    "🆔 <b>GET ID</b>",
    "━━━━━━━━━━━━━━━━━━━━",
    "",
    `💬 Chat ID: <code>${chat.id}</code>`,
    `📌 Chat Type: <code>${chat.type}</code>`,
  ];

  if ("title" in chat && chat.title) lines.push(`🏷️ Nama: <b>${escapeHtml(chat.title)}</b>`);
  if ("username" in chat && chat.username) lines.push(`🔗 Username: @${escapeHtml(chat.username)}</b>`.replace("</b>", ""));

  await ctx.api.sendMessage(chat.id, lines.join("\n"), { parse_mode: "HTML" });
});

telegramBot.command("produk", async (ctx) => { await showCatalog(ctx); });
telegramBot.command("pesananku", async (ctx) => {
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return void await ctx.reply("Belum ada data user.");
  const orders = await getUserProductOrders(String(user._id), 10);
  if (!orders.length) return void await ctx.reply("📜 <b>Belum ada riwayat pembelian produk.</b>", { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("🛍️ Produk", "catalog") });
  await ctx.reply("📜 <b>RIWAYAT PESANAN</b>\n━━━━━━━━━━━━━━━━━━━━\n\n" + orders.map(o => `📦 <b>#${o.orderNumber}</b> · ${o.status} · Rp${o.total.toLocaleString("id-ID")}`).join("\n"), { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("🛍️ Produk", "catalog") });
});

telegramBot.command("start", async (ctx) => {
  const from = ctx.from;
  if (!from) return;

  const telegramId = String(from.id);
  const [user, totalOrders] = await Promise.all([
    UserModel.findOne({ telegramId }).lean(),
    UserModel.countDocuments({ telegramId }),
  ]);

  if (!user) {
    await ctx.reply("❌ Data user belum berhasil dibuat. Silakan coba /start lagi.");
    return;
  }

  const fullName = [from.first_name, from.last_name].filter(Boolean).join(" ") || "—";
  const username = from.username ? `@${from.username}` : "—";
  const language = from.language_code ?? "—";
  const premium = from.is_premium ? "Ya ⭐" : "Tidak";
  const balance = `Rp${user.balance.toLocaleString("id-ID")}`;

  const text =
    `👋 <b>SELAMAT DATANG DI DANKA STUR</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `👤 <b>PROFIL</b>\n\n` +
    `📛 Nama          ${fullName}\n` +
    `🔗 Username      ${username}\n` +
    `🪪 Telegram ID   <code>${telegramId}</code>\n` +
    `🌐 Bahasa        ${language}\n` +
    `⭐ Premium       ${premium}\n\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `🛒 <b>AKUN TOKO</b>\n\n` +
    `💰 Saldo         ${balance}\n` +
    `📦 Pesanan       ${totalOrders}\n\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `Silakan pilih menu di bawah untuk mulai. 🛍️`;

  const keyboard = mainKeyboard(config.adminTelegramIds.has(telegramId));
  await ctx.reply(text, {
    parse_mode: "HTML",
    reply_markup: keyboard,
  });
});
telegramBot.callbackQuery("main-menu", async (ctx) => {
  if (!ctx.from) return;
  await ctx.answerCallbackQuery();
  await ctx.reply("🏠 <b>MENU UTAMA</b>\n\nSilakan pilih menu di bawah.", {
    parse_mode: "HTML",
    reply_markup: mainKeyboard(config.adminTelegramIds.has(String(ctx.from.id))),
  });
});
telegramBot.callbackQuery("shop", async (ctx) => { await ctx.answerCallbackQuery(); await showCatalog(ctx); });
telegramBot.callbackQuery("catalog", async (ctx) => { await ctx.answerCallbackQuery(); await showCatalog(ctx); });
telegramBot.callbackQuery(/^catalog:page:(.+):(\d+)$/i, async (ctx) => { await ctx.answerCallbackQuery(); const category = decodeURIComponent(ctx.match[1]); await showCatalog(ctx, category, Number(ctx.match[2])); });

telegramBot.callbackQuery(/^catalog:category:(.+)$/i, async (ctx) => {
  await ctx.answerCallbackQuery();
  await showCatalog(ctx, decodeURIComponent(ctx.match[1]));
});
telegramBot.hears("👤 Info User", async (ctx) => {
  if (!ctx.from) return;
  const telegramId = String(ctx.from.id);
  const user = await UserModel.findOne({ telegramId }).lean();
  if (!user) return void await ctx.reply("Data user belum tersedia.");
  const totalOrders = await OrderModel.countDocuments({ userId: user._id });
  const fullName = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ") || "—";
  const username = ctx.from.username ? "@" + ctx.from.username : "—";
  const language = ctx.from.language_code ?? "—";
  const premium = ctx.from.is_premium ? "Ya ⭐" : "Tidak";
  await ctx.reply(
    "👤 <b>INFORMASI USER</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━\n\n" +
    "🪪 Telegram ID   <code>" + telegramId + "</code>\n" +
    "📛 Nama         " + fullName + "\n" +
    "🔗 Username     " + username + "\n" +
    "🌐 Bahasa       " + language + "\n" +
    "⭐ Premium      " + premium + "\n\n" +
    "💰 Saldo        Rp" + user.balance.toLocaleString("id-ID") + "\n" +
    "📦 Pesanan      " + totalOrders,
    { parse_mode: "HTML", reply_markup: mainKeyboard(config.adminTelegramIds.has(telegramId)) },
  );
});
telegramBot.hears("🛍️ Catalog", async (ctx) => { await showCatalog(ctx); });
telegramBot.hears("🛒 Keranjang", async (ctx) => { const telegramId = ctx.from?.id; if (telegramId === undefined) return; const user = await UserModel.findOne({ telegramId: String(telegramId) }).select("_id").lean(); if (!user) return void await ctx.reply("Data user belum tersedia."); const cart = await getCart(String(user._id)); if (!cart?.items.length) return void await ctx.reply("🛒 Keranjang masih kosong.", { reply_markup: mainKeyboard(config.adminTelegramIds.has(String(telegramId))) }); const products = await ProductModel.find({ _id: { $in: cart.items.map((item) => item.productId) }, isActive: true }).lean(); const byId = new Map(products.map((p) => [String(p._id), p])); let total = 0; const lines = ["🛒 <b>KERANJANG</b>", ""]; for (const item of cart.items) { const p = byId.get(String(item.productId)); if (!p) continue; const subtotal = getUnitPrice(p, item.quantity) * item.quantity; total += subtotal; lines.push(p.name + " × " + item.quantity + " — Rp" + subtotal.toLocaleString("id-ID")); } lines.push("", "Total: <b>Rp" + total.toLocaleString("id-ID") + "</b>"); await ctx.reply(lines.join("\n"), { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("🛍️ Checkout Item", "cart:checkout:first").row().text("🗑️ Kosongkan", "cart:clear") }); });
telegramBot.hears("💳 Topup", async (ctx) => {
  await showTopupMenu(ctx);
});
telegramBot.hears("👥 Afiliasi", async (ctx) => {
  await ctx.reply("👥 <b>AFILIASI</b>\n\nFitur afiliasi belum tersedia di versi ini.", {
    parse_mode: "HTML",
    reply_markup: mainKeyboard(config.adminTelegramIds.has(String(ctx.from?.id))),
  });
});
telegramBot.hears("❓ Help", async (ctx) => {
  await ctx.reply("❓ <b>HELP</b>\n\nPilih produk dari Catalog, cek detailnya, lalu lanjutkan pembelian. Untuk VPS, gunakan menu VPS Installer.", {
    parse_mode: "HTML",
    reply_markup: mainKeyboard(config.adminTelegramIds.has(String(ctx.from?.id))),
  });
});
telegramBot.hears("🖥️ VPS Installer", async (ctx) => {
  await showVpsCatalog(ctx);
});
telegramBot.chatType("private").hears("☁️ Beli VPS/RDP", async (ctx) => { await showCloudCatalog(ctx); });
telegramBot.chatType("private").hears("🗄️ VPS Saya", async (ctx) => { await showMyServers(ctx); });
telegramBot.hears("⚙️ Admin Panel", adminOnly, async (ctx) => {
  if (!ctx.from) return;
  await writeAdminAudit({
    actorId: String(ctx.from.id),
    action: "ADMIN_PANEL_VIEW",
    resource: "admin",
    resourceId: String(ctx.from.id),
  });
  await openAdminPanel(ctx);
});

telegramBot.callbackQuery(/^product:([a-f\d]{24})$/i, async (ctx) => {
  await ctx.answerCallbackQuery();
  const product = await ProductModel.findOne({ _id: ctx.match[1], isActive: true }).lean();
  if (!product) return void await ctx.reply("Produk tidak tersedia.");
  const stock = product.fulfillmentType === "CUSTOM" ? "⚡ Create by Order" : `🟢 ${await getAvailableStock(String(product._id))} item`;
  const delivery = product.deliveryType === "DYNAMIC_API" ? "⚡ Dynamic API" : product.deliveryType === "FILE" ? "📁 File" : product.deliveryType === "MANUAL_PREORDER" ? "⏳ Manual / Pre-Order" : "🔑 Credential";
  const warranty = product.warrantyDuration > 0 ? `${product.warrantyDuration} ${product.warrantyUnit} (maks. ${product.maxClaims}x klaim)` : "Tanpa Garansi";
  const bulk = (product.bulkDiscounts ?? []).length
    ? "\n🏷️ <b>Harga Grosir</b>\n" + product.bulkDiscounts.slice().sort((a,b)=>a.minQty-b.minQty).map((t)=>`• ≥${t.minQty} → Rp${t.pricePerUnit.toLocaleString("id-ID")}/item`).join("\n")
    : "";
  const keyboard = new InlineKeyboard()
    .text("🛒 Beli", `qty:${product._id}:1`)
    .text("➕ Keranjang", `cart:add:${product._id}:1`).row()
    .text("🛒 Lihat Keranjang", "cart:view").row()
    .text("🔔 Restock", `dg_restock_${product._id}`).row()
    .text("⬅️ Kategori", "catalog:category:" + encodeURIComponent(product.category || "Umum"));
  const text = [
    `📦 <b>${escapeHtml(product.name)}</b>`, "━━━━━━━━━━━━━━━━━━━━", "",
    `📁 <b>Kategori:</b> ${escapeHtml(product.category || "Umum")}`,
    `💰 <b>Harga:</b> Rp${product.price.toLocaleString("id-ID")}/item`,
    `📊 <b>Stok:</b> ${stock}`,
    `🚚 <b>Delivery:</b> ${delivery}`,
    `🛡️ <b>Garansi:</b> ${warranty}`,
    bulk,
    product.description ? "\n📝 <b>Deskripsi:</b>\n" + escapeHtml(product.description) : "",
    product.deliveryMessage ? "\n📨 <b>Info Pengiriman:</b>\n" + escapeHtml(product.deliveryMessage) : "",
  ].filter(Boolean).join("\n");
  await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
});

telegramBot.callbackQuery(/^qty:([a-f\d]{24}):(\d{1,3})$/i, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const product = await ProductModel.findOne({ _id: ctx.match[1], isActive: true }).lean();
  if (!product) return void await ctx.reply("Produk tidak tersedia.");
  const requested = Number(ctx.match[2]);
  const available = product.fulfillmentType === "CUSTOM" ? 999 : await getAvailableStock(String(product._id));
  const quantity = Math.max(1, Math.min(product.fulfillmentType === "CUSTOM" ? 999 : available, requested));
  const pricing = calculatePricing(product, quantity);
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("balance").lean();
  const max = product.fulfillmentType === "CUSTOM" ? 999 : available;
  const keyboard = new InlineKeyboard()
    .text("➖5", `qty:${product._id}:${Math.max(1, quantity-5)}`)
    .text("➖1", `qty:${product._id}:${Math.max(1, quantity-1)}`)
    .text(`🔢 ${quantity}`, "noop")
    .text("➕1", `qty:${product._id}:${Math.min(max, quantity+1)}`)
    .text("➕5", `qty:${product._id}:${Math.min(max, quantity+5)}`).row();
  for (const q of [...new Set([1,2,5,10,...(product.bulkDiscounts ?? []).map(t=>t.minQty)])].filter(q=>q<=max).slice(0,5)) {
    keyboard.text(`${(product.bulkDiscounts ?? []).some(t=>t.minQty===q) ? "🏷️ " : ""}${q}x`, `qty:${product._id}:${q}`);
  }
  keyboard.row()
    .text(`➕ Keranjang (${quantity}x)`, `cart:add:${product._id}:${quantity}`)
    .text("🎟️ Promo", `dg_promo_${product._id}_${quantity}`).row()
    .text(`💳 Beli Sekarang · Rp${pricing.totalPrice.toLocaleString("id-ID")}`, `buy:${product._id}:${quantity}`).row()
    .text("✏️ Ketik Jumlah", `qtymanual:${product._id}`).row()
    .text("⬅️ Detail", `product:${product._id}`);
  const balance = user?.balance ?? 0;
  const text = `🧾 <b>JUMLAH PEMBELIAN</b>\n━━━━━━━━━━━━━━━━━━━━\n\n📦 ${escapeHtml(product.name)}\n🔢 Jumlah: <b>${quantity}x</b>\n💰 Harga/unit: <b>Rp${pricing.unitPrice.toLocaleString("id-ID")}</b>\n🏷️ Diskon: <b>Rp${pricing.discountAmount.toLocaleString("id-ID")}</b>\n💵 Total: <b>Rp${pricing.totalPrice.toLocaleString("id-ID")}</b>\n🪙 Saldo: Rp${balance.toLocaleString("id-ID")}\n\n${balance >= pricing.totalPrice ? "✅ Saldo mencukupi." : "⚠️ Saldo kurang; lanjutkan ke QRIS."}`;
  await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
});

telegramBot.callbackQuery(/^qtymanual:([a-f\d]{24})$/i, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  ctx.session.userAction = { type: "product_quantity", productId: ctx.match[1] };
  await ctx.reply("✏️ Kirim jumlah pembelian (angka bulat 1–999). Ketik /batal untuk membatalkan.");
});

telegramBot.callbackQuery(/^cart:add:([a-f\d]{24}):(\d{1,3})$/i, async (ctx) => {
  await ctx.answerCallbackQuery({ text: "Keranjang diperbarui." });
  if (!ctx.from) return;
  const product = await ProductModel.findOne({ _id: ctx.match[1], isActive: true }).lean();
  if (!product) return void await ctx.reply("Produk tidak tersedia.");
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return void await ctx.reply("Data user belum tersedia.");
  const quantity = Number(ctx.match[2]);
  const cart = await getCart(String(user._id));
  const current = cart?.items.find((i) => String(i.productId) === String(product._id))?.quantity ?? 0;
  const next = current + quantity;
  if (product.fulfillmentType !== "CUSTOM" && next > await getAvailableStock(String(product._id))) return void await ctx.reply("Stok tidak cukup.");
  await setCartItem(String(user._id), String(product._id), next);
  await ctx.reply(`🛒 <b>${escapeHtml(product.name)}</b> × ${next} masuk keranjang.`, { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("🛒 Keranjang", "cart:view").text("🛍️ Lanjut Belanja", "catalog") });
});

async function renderUserCart(ctx: Context, userId: string): Promise<void> {
  const summary = await getCartSummary(userId);
  const keyboard = new InlineKeyboard();
  if (!summary.items.length) {
    keyboard.text("🛍️ Catalog", "catalog").row().text("🏠 Menu", "main-menu");
    return void await ctx.reply("🛒 <b>KERANJANG KOSONG</b>", { parse_mode: "HTML", reply_markup: keyboard });
  }
  const lines = ["🛒 <b>KERANJANG BELANJA</b>", "━━━━━━━━━━━━━━━━━━━━", ""];
  for (const item of summary.items) {
    const status = item.isAvailable ? (item.fulfillmentType === "CUSTOM" ? "⚡ Create by Order" : `🟢 Stok ${item.availableStock}`) : `🔴 ${item.unavailableReason}`;
    lines.push(`📦 <b>${escapeHtml(item.productName)}</b>`, `   ${item.quantity}x × Rp${item.unitPrice.toLocaleString("id-ID")} = <b>Rp${item.lineTotalPrice.toLocaleString("id-ID")}</b>`, `   ${status}`, "");
    keyboard.text("➖", `dg_cart_dec_${item.productId}`).text("➕", `dg_cart_inc_${item.productId}`).text("🗑️", `dg_cart_del_${item.productId}`).row();
  }
  lines.push("━━━━━━━━━━━━━━━━━━━━", `🔢 Total item: <b>${summary.totalQuantity}</b>`, `💰 Subtotal: Rp${summary.totalRawPrice.toLocaleString("id-ID")}`, `🏷️ Diskon: -Rp${summary.totalDiscount.toLocaleString("id-ID")}`, `💵 <b>Total: Rp${summary.totalPrice.toLocaleString("id-ID")}</b>`);
  if (summary.isCartValid) keyboard.text(`💳 Checkout Semua · Rp${summary.totalPrice.toLocaleString("id-ID")}`, "cart:checkout").row();
  else keyboard.text("⚠️ Ada item tidak tersedia", "noop").row();
  keyboard.text("🗑️ Kosongkan", "cart:clear").text("🛍️ Belanja Lagi", "catalog").row();
  await ctx.reply(lines.join("\n"), { parse_mode: "HTML", reply_markup: keyboard });
}

telegramBot.callbackQuery("cart:view", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return void await ctx.reply("Data user belum tersedia.");
  await renderUserCart(ctx, String(user._id));
});

telegramBot.callbackQuery(/^dg_cart_inc_([a-f\d]{24})$/i, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return;
  const product = await ProductModel.findOne({ _id: ctx.match[1], isActive: true }).lean();
  if (!product) return void await ctx.reply("Produk tidak tersedia.");
  const cart = await getCart(String(user._id));
  const current = cart?.items.find((item) => String(item.productId) === String(product._id))?.quantity ?? 0;
  const next = current + 1;
  if (product.fulfillmentType !== "CUSTOM" && next > await getAvailableStock(String(product._id))) return void await ctx.reply("Stok tidak cukup.");
  await setCartItem(String(user._id), String(product._id), next);
  await renderUserCart(ctx, String(user._id));
});

telegramBot.callbackQuery(/^dg_cart_dec_([a-f\d]{24})$/i, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return;
  const cart = await getCart(String(user._id));
  const current = cart?.items.find((item) => String(item.productId) === String(ctx.match[1]))?.quantity ?? 0;
  await setCartItem(String(user._id), String(ctx.match[1]), Math.max(0, current - 1));
  await renderUserCart(ctx, String(user._id));
});

telegramBot.callbackQuery(/^dg_cart_del_([a-f\d]{24})$/i, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return;
  await setCartItem(String(user._id), String(ctx.match[1]), 0);
  await renderUserCart(ctx, String(user._id));
});

telegramBot.callbackQuery(/^cart:set:([a-f\d]{24}):(\d{1,3})$/i, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return;
  const product = await ProductModel.findOne({ _id: ctx.match[1], isActive: true }).lean();
  if (!product) return void await ctx.reply("Produk tidak tersedia.");
  const quantity = Number(ctx.match[2]);
  if (quantity > 0 && product.fulfillmentType !== "CUSTOM" && quantity > await getAvailableStock(String(product._id))) return void await ctx.reply("Stok tidak cukup.");
  await setCartItem(String(user._id), String(product._id), quantity);
  await renderUserCart(ctx, String(user._id));
});

telegramBot.callbackQuery("cart:checkout", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return;
  const summary = await getCartSummary(String(user._id));
  if (!summary.items.length) return void await ctx.reply("Keranjang kosong.");
  if (!summary.isCartValid) return void await ctx.reply("Ada produk yang stoknya berubah. Periksa keranjang lagi.");
  await ctx.reply("🧾 <b>CHECKOUT SEMUA</b>\n\n" + summary.items.map(i=>`• ${escapeHtml(i.productName)} × ${i.quantity} = Rp${i.lineTotalPrice.toLocaleString("id-ID")}`).join("\n") + `\n\n💵 Total: <b>Rp${summary.totalPrice.toLocaleString("id-ID")}</b>`, { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("💳 Lanjut Bayar", "cart:pay").row().text("⬅️ Keranjang", "cart:view") });
});

telegramBot.callbackQuery("cart:pay", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return;
  const summary = await getCartSummary(String(user._id));
  if (!summary.isCartValid || !summary.items.length) return void await ctx.reply("Keranjang berubah atau kosong. Buka keranjang lagi.");
  await ctx.reply("💳 Checkout multi-produk akan dibuat sebagai satu order. Gunakan tombol pembayaran setelah invoice dibuat.");
  await startCheckout(ctx, summary.items.map((i)=>({productId:i.productId, quantity:i.quantity})), String(user._id));
});

telegramBot.callbackQuery("cart:clear", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (user) await clearCart(String(user._id));
  await ctx.reply("🗑️ Keranjang dikosongkan.", { reply_markup: mainKeyboard(config.adminTelegramIds.has(String(ctx.from.id))) });
});

async function startCheckout(ctx: Context, requestedItems: {productId:string; quantity:number}[], userId: string, promoDiscountAmount = 0, promoCode?: string): Promise<void> {
  const telegramId = String(ctx.from?.id ?? "");
  if (!telegramId) return;
  const idempotencyKey = `checkout:${telegramId}:${ctx.callbackQuery?.id ?? crypto.randomUUID()}`;
  const existing = await OrderModel.findOne({ idempotencyKey }).lean();
  if (existing) return void await ctx.reply(`Pesanan ${existing.orderNumber} sudah dibuat.`);
  const orderNumber = `ORD-${crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;
  const mongoOrderId = new mongoose.Types.ObjectId();
  console.log("[checkout:session:start]", { telegramId, orderNumber, userId });
  const sessionDb = await mongoose.startSession();
  console.log("[checkout:session:ready]", { orderNumber });
  const reservedByProduct: {productId:string; values:string[]}[] = [];
  let baseAmount = 0;
  let orderId = "";
  let paidFromBalance = false;
  const expiresAt = new Date(Date.now() + config.PAYMENT_EXPIRY_MINUTES * 60_000);
  try {
    console.log("[checkout:transaction:start]", { orderNumber });
    await sessionDb.withTransaction(async () => {
      console.log("[checkout:transaction:body]", { orderNumber });
      const items: {productId: mongoose.Types.ObjectId; name: string; unitPrice: number; quantity: number}[] = [];
      for (const requested of requestedItems) {
        const product = await ProductModel.findOne({ _id: requested.productId, isActive:true }).session(sessionDb).lean();
        if (!product) throw new Error("PRODUCT_NOT_FOUND");
        const pricing = calculatePricing(product, requested.quantity);
        if (product.fulfillmentType === "CUSTOM") {
          items.push({productId: product._id, name: product.name, unitPrice: pricing.unitPrice, quantity: requested.quantity});
          baseAmount += pricing.totalPrice;
          continue;
        }
        await syncLegacyStock(String(product._id));
        const availableRows = await DigitalStockModel.find({ productId: product._id, status:"AVAILABLE" }).sort({createdAt:1,_id:1}).limit(requested.quantity).session(sessionDb);
        if (availableRows.length !== requested.quantity) throw new Error("INSUFFICIENT_STOCK");
        const reserved = availableRows.map((row) => row.value);
        const reservedUpdate = await DigitalStockModel.updateMany(
          { _id: { $in: availableRows.map((row) => row._id) }, status:"AVAILABLE" },
          { $set:{ status:"RESERVED", orderId:mongoOrderId, reservedAt:new Date() } },
          { session:sessionDb },
        );
        if (reservedUpdate.modifiedCount !== requested.quantity) throw new Error("STOCK_RESERVATION_FAILED");
        reservedByProduct.push({productId:String(product._id), values:reserved});
        items.push({productId:product._id, name:product.name, unitPrice:pricing.unitPrice, quantity:requested.quantity});
        baseAmount += pricing.totalPrice;
      }
      console.log("[checkout:transaction:stock-done]", { orderNumber, baseAmount });
      const order = await OrderModel.create([{
        _id:mongoOrderId, orderNumber, userId: new mongoose.Types.ObjectId(userId), items,
        reservedStock: reservedByProduct.flatMap((x)=>x.values), subtotal:baseAmount, total:Math.max(1, baseAmount - Math.max(0, promoDiscountAmount)), promoCode:promoCode?.trim().toUpperCase(), promoDiscount:Math.max(0, promoDiscountAmount), expiresAt, idempotencyKey,
      }], {session:sessionDb});
      orderId = String(order[0]!._id);
      console.log("[checkout:transaction:order-created]", { orderNumber, orderId });
      const discountedBaseAmount = Math.max(1, baseAmount - Math.max(0, promoDiscountAmount));
      const balanceDebit = await UserModel.updateOne(
        { _id: new mongoose.Types.ObjectId(userId), balance: { $gte: discountedBaseAmount } },
        { $inc: { balance: -discountedBaseAmount } },
        { session: sessionDb },
      );
      console.log("[checkout:transaction:balance-check]", { orderNumber, modifiedCount: balanceDebit.modifiedCount });
      if (balanceDebit.modifiedCount === 1) {        const payment = await PaymentModel.create([{
          orderId: order[0]!._id, provider:"balance", providerReference:orderNumber, merchantId:config.GOPAY_MERCHANT_ID || "balance",
          amount:discountedBaseAmount, baseAmount:discountedBaseAmount, uniqueCode:0, status:"PAID", paidAt:new Date(), expiresAt, qrisPayload:"", qrisImage:"",
        }], {session:sessionDb});
        await OrderModel.updateOne({_id:order[0]!._id},{$set:{paymentId:payment[0]!._id,status:"PAID"}},{session:sessionDb});
        paidFromBalance = true;
      } else {
        const activeMerchantId = await gateway.getActiveMerchantId();
        const existingAmounts = await PaymentModel.distinct("amount", {status:"PENDING",expiresAt:{$gt:new Date()}});
        const amount = allocateUniqueAmount(discountedBaseAmount, new Set(existingAmounts));
        baseAmount = discountedBaseAmount;
        const payment = await PaymentModel.create([{
          orderId: order[0]!._id, provider:"gobiz", providerReference:orderNumber, merchantId:activeMerchantId,
          amount, baseAmount, uniqueCode:amount-baseAmount, expiresAt, qrisPayload:"", qrisImage:"",
        }], {session:sessionDb});
        await OrderModel.updateOne({_id:order[0]!._id},{$set:{paymentId:payment[0]!._id}},{session:sessionDb});
      }
    });
    console.log("[checkout:transaction:done]", { orderNumber, orderId, paidFromBalance });
  } catch (error) {
    console.error("[checkout:error]", { orderNumber, error: error instanceof Error ? error.message : String(error) });
    const message = error instanceof Error && error.message === "INSUFFICIENT_STOCK" ? "Stok tidak cukup." : "Checkout gagal: " + (error instanceof Error ? error.message : "unknown");
    return void await ctx.reply("❌ " + message);
  } finally { if (sessionDb.inTransaction()) await sessionDb.abortTransaction().catch(()=>{}); await sessionDb.endSession().catch(()=>{}); }
  const payment = await PaymentModel.findOne({orderId}).lean();
  if (!payment) return void await ctx.reply("❌ Payment gagal dibuat.");
  if (paidFromBalance) {
    if (promoCode) await PromoCodeModel.findOneAndUpdate({ code: promoCode.trim().toUpperCase(), isActive: true }, { $inc: { usedCount: 1 }, $addToSet: { usedBy: telegramId } }).catch((error) => console.error("[checkout:promo-update-error]", error));
    try {
      await queues["order-fulfillment"].add("fulfill-order", { orderId });
      console.log("[checkout:queue-added]", { orderNumber, orderId });
    } catch (error) {
      console.error("[checkout:queue-error]", { orderNumber, orderId, error });
    }
    await clearCart(userId).catch((error) => console.error("[checkout:clear-cart-error]", error));
    return void await ctx.reply(`✅ <b>Pembayaran berhasil dari saldo.</b>\n\n🧾 Order: <code>${orderNumber}</code>\n💵 Total: Rp${payment.amount.toLocaleString("id-ID")}\n\n⏳ Pesanan sedang diproses...`, { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("📜 Pesanan Saya", "orders") });
  }
  try {
    const invoice = await gateway.createInvoice({amount:payment.amount, reference:orderNumber});
    await PaymentModel.updateOne({orderId},{$set:{expiresAt:invoice.expiresAt,qrisImage:invoice.imageDataUri}});
    await ctx.replyWithPhoto(new InputFile(Buffer.from(invoice.imageDataUri.split(",")[1] ?? "","base64"),"qris.png"),{
      caption:`🧾 <b>ORDER #${orderNumber}</b>\n\n${requestedItems.map(i=>`• ${i.quantity}x`).join(" ")}\n💵 Total: Rp${payment.baseAmount.toLocaleString("id-ID")}\n💳 Bayar tepat: Rp${payment.amount.toLocaleString("id-ID")}\n⏱ Berlaku sampai ${invoice.expiresAt.toLocaleString("id-ID")}`,
      parse_mode:"HTML", reply_markup:new InlineKeyboard().text("✅ Saya Sudah Bayar", `dg_chk_${orderId}`).row().text("❌ Batal", `dg_cncl_${orderId}`).row().text("📜 Pesanan Saya","orders").text("🛒 Keranjang","cart:view"),
    });
    await clearCart(userId);
  } catch (error) {
    await DigitalStockModel.updateMany({ orderId: new mongoose.Types.ObjectId(orderId), status:"RESERVED" }, { $set:{status:"AVAILABLE"}, $unset:{orderId:1,reservedAt:1} });
    await OrderModel.updateOne({_id:orderId,status:"PENDING_PAYMENT"},{$set:{status:"FAILED"}});
    await PaymentModel.updateOne({orderId,status:"PENDING"},{$set:{status:"CANCELLED"}});
    return void await ctx.reply("❌ Gagal membuat invoice: " + (error instanceof Error ? error.message : "unknown"));
  }
}

telegramBot.callbackQuery(/^dg_buy_([a-f\d]{24})_(\d+)_(\d+)$/i, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const product = await ProductModel.findOne({ _id: ctx.match[1], isActive: true }).lean();
  if (!product) return void await ctx.reply("Produk tidak tersedia.");
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return void await ctx.reply("Data user belum tersedia.");
  const requested = Math.max(1, Number(ctx.match[2]) || 1);
  const available = product.fulfillmentType === "CUSTOM" ? 999 : await getAvailableStock(String(product._id));
  const quantity = Math.min(requested, Math.max(1, available));
  await startCheckout(ctx, [{ productId: String(product._id), quantity }], String(user._id), 0);
});

telegramBot.callbackQuery(/^buy:([a-f\d]{24}):(\d{1,3})(?::promo:([A-Z0-9_-]+))?$/i, async (ctx) => {
  console.log("[telegram:buy:start]", ctx.callbackQuery?.id, ctx.callbackQuery?.data);
  await Promise.race([
    ctx.answerCallbackQuery(),
    new Promise<void>((resolve) => setTimeout(resolve, 1500)),
  ]).catch((error) => console.error("[telegram:buy:answer-error]", error));
  console.log("[telegram:buy:after-answer]", ctx.callbackQuery?.id);
  if (!ctx.from) return;
  const quantity = Number(ctx.match[2]);
  if (!Number.isSafeInteger(quantity) || quantity < 1) return void await ctx.reply("Jumlah tidak valid.");
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return void await ctx.reply("Data user belum tersedia.");
  let discount=0; let promoCode:string|undefined;
  if(ctx.match[3]){ promoCode=decodeURIComponent(ctx.match[3]); const product=await ProductModel.findById(ctx.match[1]).lean(); if(product){const pricing=calculatePricing(product,quantity);const validation=await validatePromo(promoCode,String(ctx.from.id),pricing.totalPrice);if(!validation.valid)return void await ctx.reply(validation.message,{parse_mode:"HTML"});discount=validation.discountAmount;} }
  console.log("[telegram:buy:checkout]", ctx.match[1], quantity, discount);
  await startCheckout(ctx, [{productId:ctx.match[1], quantity}], String(user._id), discount, promoCode);
  console.log("[telegram:buy:done]", ctx.callbackQuery?.id);
});

telegramBot.callbackQuery(/^(?:dg_chk_|dg_chkpay_)(.+)$/i, async (ctx) => {
  await ctx.answerCallbackQuery({ text: "Mengecek pembayaran..." });
  if (!ctx.from) return;
  const orderId = ctx.match[1];
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id telegramId").lean();
  if (!user || !mongoose.Types.ObjectId.isValid(orderId)) return void await ctx.reply("Invoice tidak ditemukan.");
  const order = await OrderModel.findOne({ _id: orderId, userId: user._id }).lean();
  if (!order) return void await ctx.reply("Invoice ini bukan milik kamu.");
  const payment = await PaymentModel.findOne({ orderId: order._id }).lean();
  if (!payment) return void await ctx.reply("Payment tidak ditemukan.");
  if (payment.status === "PAID" || order.status === "PAID" || order.status === "FULFILLED") return void await ctx.reply("✅ Pembayaran sudah terkonfirmasi. Pesanan sedang diproses.");
  if (payment.status !== "PENDING") return void await ctx.reply("⚠️ Payment sudah tidak aktif.");
  if (payment.expiresAt.getTime() <= Date.now()) return void await ctx.reply("⏱ Payment sudah kedaluwarsa.");
  const settlement = await gateway.getPaymentStatus({ amount: payment.amount, createdAt: payment.createdAt, expiresAt: payment.expiresAt, merchantId: payment.merchantId });
  if (!settlement) return void await ctx.reply("⏳ Pembayaran belum terdeteksi. Pastikan nominal yang dibayar tepat.");
  const applied = await applySettlement({ paymentId: String(payment._id), orderId: String(order._id), telegramId: String(user.telegramId), transactionId: settlement.transactionId, settlement });
  if (!applied) return void await ctx.reply("⚠️ Pembayaran sudah diproses atau tidak dapat diproses ulang.");
  await queues["order-fulfillment"].add("fulfill-order", { orderId: String(order._id) });
  await ctx.reply("✅ <b>Pembayaran terkonfirmasi.</b>\n\n⏳ Pesanan sedang diproses...", { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("📜 Pesanan Saya", "orders") });
});

telegramBot.callbackQuery(/^(?:dg_cncl_|dg_cncltopup_)(.+)$/i, async (ctx) => {
  await ctx.answerCallbackQuery({ text: "Pembayaran dibatalkan." });
  if (!ctx.from) return;
  const orderId = ctx.match[1];
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user || !mongoose.Types.ObjectId.isValid(orderId)) return void await ctx.reply("Invoice tidak ditemukan.");
  const order = await OrderModel.findOne({ _id: orderId, userId: user._id }).lean();
  if (!order) return void await ctx.reply("Invoice ini bukan milik kamu.");
  const payment = await PaymentModel.findOne({ orderId: order._id }).lean();
  if (!payment || payment.status !== "PENDING" || order.status !== "PENDING_PAYMENT") return void await ctx.reply("⚠️ Payment ini sudah tidak bisa dibatalkan.");
  await PaymentModel.updateOne({ _id: payment._id, status: "PENDING" }, { $set: { status: "CANCELLED" } });
  await OrderModel.updateOne({ _id: order._id, status: "PENDING_PAYMENT" }, { $set: { status: "CANCELLED" } });
  await DigitalStockModel.updateMany({ orderId: order._id, status: "RESERVED" }, { $set: { status: "AVAILABLE" }, $unset: { orderId: 1, reservedAt: 1 } });
  await ctx.reply("❌ <b>Pembayaran dibatalkan.</b>\nStok yang sempat di-reserve sudah dikembalikan.", { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("🛍️ Catalog", "catalog") });
});

telegramBot.callbackQuery("orders", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return;
  const orders = await getUserProductOrders(String(user._id), 10);
  if (!orders.length) return void await ctx.reply("📜 Belum ada pesanan.", {reply_markup:new InlineKeyboard().text("🛍️ Catalog","catalog")});
  const keyboard = new InlineKeyboard();
  for (const order of orders) keyboard.text(`#${order.orderNumber} · ${order.status}`, `order:${order._id}`).row();
  await ctx.reply("📜 <b>RIWAYAT PESANAN</b>\n━━━━━━━━━━━━━━━━━━━━\n\n" + orders.map(o=>`#${o.orderNumber} · ${o.status} · Rp${o.total.toLocaleString("id-ID")}`).join("\n"), {parse_mode:"HTML",reply_markup:keyboard});
});

telegramBot.callbackQuery(/^order:([a-f\d]{24})$/i, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({telegramId:String(ctx.from.id)}).select("_id").lean();
  const order = user ? await OrderModel.findOne({_id:ctx.match[1],userId:user._id}).lean() : null;
  if (!order) return void await ctx.reply("Order tidak ditemukan.");
  const fulfillment = await FulfillmentModel.findOne({ orderId: order._id }).select("+result status error").lean();
  const keyboard = new InlineKeyboard();
  const soldStocks = order.status === "FULFILLED"
    ? await DigitalStockModel.find({ orderId: order._id, status: "SOLD", soldTo: String(ctx.from.id) }).select("_id accountCode").lean()
    : [];
  for (const stock of soldStocks) {
    if (stock.accountCode) keyboard.text(`🔐 2FA ${stock.accountCode}`, `totp_refresh_${stock._id}`).row();
  }
  const product = order.items[0] ? await ProductModel.findById(order.items[0].productId).select("warrantyDuration warrantyUnit maxClaims deliveryMessage").lean() : null;
  let warrantyOpen = false;
  if (product && product.warrantyDuration > 0 && product.warrantyUnit !== "NONE") {
    const expires = new Date(order.createdAt);
    if (product.warrantyUnit === "HOURS") expires.setHours(expires.getHours() + product.warrantyDuration);
    else if (product.warrantyUnit === "DAYS") expires.setDate(expires.getDate() + product.warrantyDuration);
    else if (product.warrantyUnit === "WEEKS") expires.setDate(expires.getDate() + product.warrantyDuration * 7);
    else if (product.warrantyUnit === "MONTHS") expires.setMonth(expires.getMonth() + product.warrantyDuration);
    warrantyOpen = expires.getTime() > Date.now();
  }
  if (warrantyOpen && order.status === "FULFILLED") keyboard.text("🛡️ Ajukan Garansi", "claim:" + order._id).row();
  keyboard.text("⬅️ Riwayat","orders");
  let delivered = "";
  if (fulfillment?.result) {
    try {
      const values = JSON.parse(fulfillment.result) as string[];
      if (values.length) delivered = "\n\n🔑 <b>DATA / HASIL PENGIRIMAN</b>\n" + values.map((v) => "<code>" + escapeHtml(v) + "</code>").join("\n");
    } catch {}
  }
  if (product?.deliveryMessage) delivered += "\n\n📨 <b>Info Pengiriman:</b>\n" + escapeHtml(product.deliveryMessage);
  await ctx.reply(`🧾 <b>ORDER DETAIL</b>\n\n🆔 <code>${order.orderNumber}</code>\n📦 ${order.items.map(i=>`${escapeHtml(i.name)} × ${i.quantity} · Rp${(i.unitPrice*i.quantity).toLocaleString("id-ID")}`).join("\n")}\n\n💵 <b>Total Rp${order.total.toLocaleString("id-ID")}</b>\n📊 Status: <b>${order.status}</b>${delivered}`,{parse_mode:"HTML",reply_markup:keyboard});
});

telegramBot.callbackQuery("claim:cancel", async (ctx) => { await ctx.answerCallbackQuery(); if (ctx.session.userAction?.type === "warranty_claim") ctx.session.userAction = undefined; await ctx.reply("❌ Klaim garansi dibatalkan."); });

telegramBot.callbackQuery(/^claim:([a-f\d]{24})$/i, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({telegramId:String(ctx.from.id)}).select("_id").lean();
  const order = user ? await OrderModel.findOne({_id:ctx.match[1],userId:user._id}).lean() : null;
  const item = order?.items[0];
  if (!order || !item) return void await ctx.reply("Order tidak ditemukan.");
  ctx.session.userAction = {type:"warranty_claim", orderId:String(order._id), productId:String(item.productId)};
  await ctx.reply("🛡️ Kirim alasan klaim garansi. Ketik /batal untuk membatalkan.");
});

telegramBot.callbackQuery(/^dg_restock_([a-f\d]{24})$/i, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const product = await ProductModel.findOne({_id:ctx.match[1],isActive:true}).select("name").lean();
  if (!product) return void await ctx.reply("Produk tidak ditemukan.");
  const ok = await subscribeRestock(String(product._id), String(ctx.from.id), String(ctx.chat?.id ?? ctx.from.id));
  await ctx.reply(ok ? `🔔 Notifikasi restock untuk <b>${escapeHtml(product.name)}</b> diaktifkan.` : "ℹ️ Kamu sudah terdaftar untuk notifikasi restock.", {parse_mode:"HTML"});
});

telegramBot.callbackQuery(/^totp_refresh_([a-f\d]{24})$/i, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const result = await getTotpForStock(ctx.match[1], String(ctx.from.id));
  if (!result.success) return void await ctx.reply(result.reason === "NO_TOTP" ? "❌ Produk ini tidak memiliki TOTP." : "❌ Kode 2FA tidak tersedia.");
  await ctx.reply(`🔐 <b>Kode 2FA</b>\n\nAkun: <code>${escapeHtml(result.accountCode)}</code>\nKode: <code>${result.token.slice(0,3)} ${result.token.slice(3)}</code>\n⏳ Berlaku ${result.remainingSeconds} detik.`, {parse_mode:"HTML",reply_markup:new InlineKeyboard().text("🔄 Refresh","totp_refresh_"+result.stockId)});
});

telegramBot.callbackQuery(/^dg_promo_([a-f\d]{24})_(\d{1,3})$/i, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  ctx.session.userAction = {type:"product_promo",productId:ctx.match[1],quantity:Number(ctx.match[2])};
  await ctx.reply("🎟️ Kirim kode promo/voucher. Ketik /batal untuk membatalkan.");
});

telegramBot.callbackQuery("noop", async (ctx) => { await ctx.answerCallbackQuery(); });

telegramBot.on("message:text", async (ctx, next) => {
  if (!ctx.from || !ctx.session.userAction) return next();
  const action = ctx.session.userAction;
  if (action.type === "warranty_claim") {
    if (ctx.message.text.trim().toLowerCase() === "/batal") { ctx.session.userAction=undefined; return void await ctx.reply("❌ Dibatalkan."); }
    ctx.session.userAction=undefined;
    try {
      const user = await UserModel.findOne({telegramId:String(ctx.from.id)}).select("_id").lean();
      if (!user) return void await ctx.reply("Data user belum tersedia.");
      await createWarrantyClaim({orderId:action.orderId,userId:String(user._id),productId:action.productId,reason:ctx.message.text.trim()});
      await ctx.reply("✅ Klaim garansi berhasil diajukan. Admin akan memprosesnya.");
    } catch(error) { await ctx.reply("❌ Gagal mengajukan klaim: " + (error instanceof Error ? error.message : "unknown")); }
    return;
  }
  if (action.type === "product_promo") {
    const raw=ctx.message.text.trim();
    if(raw.toLowerCase()==="/batal"){ctx.session.userAction=undefined;return void await ctx.reply("❌ Dibatalkan.");}
    const product=await ProductModel.findOne({_id:action.productId,isActive:true}).lean();
    if(!product){ctx.session.userAction=undefined;return void await ctx.reply("Produk tidak tersedia.");}
    const pricing=calculatePricing(product,action.quantity);
    const validation=await validatePromo(raw,String(ctx.from.id),pricing.totalPrice);
    if(!validation.valid) return void await ctx.reply(validation.message,{parse_mode:"HTML"});
    ctx.session.userAction=undefined;
    await ctx.reply(`🎟️ ${validation.message}\n\n📦 ${escapeHtml(product.name)} × ${action.quantity}\n💵 Total: <b>Rp${validation.discountedPrice.toLocaleString("id-ID")}</b>`,{parse_mode:"HTML",reply_markup:new InlineKeyboard().text("💳 Beli dengan Promo",`buy:${product._id}:${action.quantity}:promo:${encodeURIComponent(raw.trim().toUpperCase())}`)});
    return;
  }
  if (action.type === "product_quantity") {
    const raw=ctx.message.text.trim();
    if (raw.toLowerCase()==="/batal") {ctx.session.userAction=undefined; return void await ctx.reply("❌ Dibatalkan.");}
    if (!/^\d{1,3}$/.test(raw) || Number(raw)<1 || Number(raw)>999) return void await ctx.reply("❌ Masukkan angka 1–999.");
    ctx.session.userAction=undefined;
    const product=await ProductModel.findOne({_id:action.productId,isActive:true}).lean();
    if(!product) return void await ctx.reply("Produk tidak tersedia.");
    const qty=Number(raw);
    const max=product.fulfillmentType==="CUSTOM"?999:await getAvailableStock(String(product._id));
    if(qty>max) return void await ctx.reply(`❌ Stok hanya ${max}.`);
    const pricing=calculatePricing(product,qty);
    await ctx.reply(`🧾 <b>${escapeHtml(product.name)}</b>\n\nJumlah: <b>${qty}x</b>\nHarga/unit: Rp${pricing.unitPrice.toLocaleString("id-ID")}\nTotal: <b>Rp${pricing.totalPrice.toLocaleString("id-ID")}</b>`,{parse_mode:"HTML",reply_markup:new InlineKeyboard().text("💳 Beli Sekarang",`buy:${product._id}:${qty}`).text("➕ Keranjang",`cart:add:${product._id}:${qty}`)});
    return;
  }
  return next();
});

telegramBot.callbackQuery("check", async (ctx) => { await ctx.answerCallbackQuery(); if (!ctx.from) return; await ctx.reply("Status pesanan Anda diperbarui otomatis setelah settlement GoBiz terverifikasi."); });
telegramBot.callbackQuery("help", async (ctx) => { await ctx.answerCallbackQuery(); await ctx.reply("Pilih produk, pastikan detail pesanan, lalu bayar melalui QRIS sebelum masa berlaku habis."); });
telegramBot.callbackQuery("admin-contact", async (ctx) => { await ctx.answerCallbackQuery(); await ctx.reply(config.ADMIN_CONTACT || "Hubungi admin toko untuk bantuan."); });
telegramBot.callbackQuery("admin-panel", adminOnly, async (ctx) => {
  if (!ctx.from) return;
  await ctx.answerCallbackQuery();
  await writeAdminAudit({
    actorId: String(ctx.from.id),
    action: "ADMIN_PANEL_VIEW",
    resource: "admin",
    resourceId: String(ctx.from.id),
  });
  await openAdminPanel(ctx);
});
registerTopupHandlers(telegramBot, gateway);
registerVpsUser(telegramBot, queues["vps-install"], gateway);
const cloudDeps = createCloudDeps(telegramBot, queues);
registerCloudUser(telegramBot, cloudDeps, gateway);
registerCloudAdmin(telegramBot, cloudDeps);
registerAdminPanel(telegramBot, gateway);

telegramBot.on("callback_query:data", async (ctx) => {
  console.error("[telegram:unhandled-callback]", ctx.callbackQuery.data);
  await ctx.answerCallbackQuery({ text: "Tombol tidak dikenali / versi bot belum ter-update.", show_alert: true }).catch(() => undefined);
});

telegramBot.catch(async (error) => {
  const updateId = error.ctx.update.update_id;
  console.error("[telegram:handler-error]", error.error);
  if (error.ctx.callbackQuery) {
    console.error("[telegram:callback-error]", error.ctx.callbackQuery.data);
  }
  await AuditLogModel.create({
    actorId: "system",
    action: "BOT_HANDLER_ERROR",
    resource: "telegram-update",
    resourceId: String(updateId),
    metadata: { error: error.error instanceof Error ? error.error.message : String(error.error) },
  }).catch(() => undefined);
});

export { telegramBot, redis, queueRedis, queues, gateway, cloudDeps };
