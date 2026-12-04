import { Bot, InlineKeyboard, InputFile, session, type Context } from "grammy";
import mongoose from "mongoose";
import { loadConfig } from "../config/env.js";
import { UserModel, ProductModel, OrderModel, PaymentModel, AuditLogModel } from "../database/models/index.js";
import { GoBizGateway } from "../integrations/payment/gobiz.js";
import { allocateUniqueAmount } from "../modules/payments/settlement.js";
import { reserveInventory, restoreInventory } from "../modules/orders/inventory-reservation.js";
import { adminOnly, writeAdminAudit } from "../modules/admin/auth.js";
import { openAdminPanel, registerAdminPanel, type AdminContext, type AdminSession } from "../modules/admin/panel.js";
import { parseProductInput, parseStockInput } from "../modules/admin/input.js";
import { createQueues, createRedisConnection } from "../workers/queues/index.js";
import { registerVpsUser, showVpsCatalog } from "../modules/vps/user.js";
import { mainKeyboard } from "./keyboards.js";
import { getUnitPrice, getAvailableStock, getCart, setCartItem, clearCart, createWarrantyClaim } from "../modules/products/service.js";

function escapeHtml(value: string): string {\n  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;");\n}\n\nconst config = loadConfig();
const telegramBot = new Bot<AdminContext>(config.BOT_TOKEN);
const redis = createRedisConnection(config.REDIS_URL);
const queues = createQueues(redis);
const gateway = new GoBizGateway({
  merchantId: config.GOPAY_MERCHANT_ID,
  staticPayload: config.QRIS_STATIC_PAYLOAD ?? "",
  accessToken: async () => config.GOPAY_ACCESS_TOKEN ?? "",
});

telegramBot.use(session({ initial: (): AdminSession => ({}) }));

telegramBot.use(async (ctx, next) => {
  const user = ctx.from;
  if (!user) return;
  await UserModel.updateOne({ telegramId: String(user.id) }, { $set: { username: user.username, firstName: user.first_name, lastName: user.last_name } }, { upsert: true, setDefaultsOnInsert: true });
  await next();
});

async function showCatalog(ctx: Context, category?: string): Promise<void> {
  const normalizedCategory = category?.trim();
  const filter = normalizedCategory
    ? { isActive: true, category: normalizedCategory }
    : { isActive: true };

  if (!normalizedCategory) {
    const products = await ProductModel.find({ isActive: true }).select("category").lean();
    const categories = [...new Set(products.map((product) => product.category || "Umum"))].sort((a, b) => a.localeCompare(b, "id"));
    if (categories.length === 0) {
      await ctx.reply("Belum ada produk yang tersedia.", { reply_markup: mainKeyboard() });
      return;
    }

    const keyboard = new InlineKeyboard();
    for (const item of categories) keyboard.text("📁 " + item, "catalog:category:" + encodeURIComponent(item)).row();
    keyboard.row().text("🏠 Menu Utama", "main-menu");
    await ctx.reply("🛍️ <b>KATALOG PRODUK</b>\n\nPilih kategori:", {
      parse_mode: "HTML",
      reply_markup: keyboard,
    });
    return;
  }

  const products = await ProductModel.find(filter).select("name description price stock category fulfillmentType deliveryType").limit(50).lean();
  if (products.length === 0) {
    await ctx.reply("Tidak ada produk di kategori ini.", {
      reply_markup: new InlineKeyboard().text("⬅️ Kategori", "catalog").row().text("🏠 Menu Utama", "main-menu"),
    });
    return;
  }

  const keyboard = new InlineKeyboard();
  for (const product of products) {
    keyboard.text(
      product.name + " · Rp" + product.price.toLocaleString("id-ID"),
      "product:" + String(product._id),
    ).row();
  }
  keyboard.row().text("⬅️ Kategori", "catalog").text("🏠 Menu", "main-menu");
  await ctx.reply(
    "📁 <b>" + normalizedCategory.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + "</b>\n\nPilih produk:",
    { parse_mode: "HTML", reply_markup: keyboard },
  );
}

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
  await ctx.reply("💳 <b>TOPUP</b>\n\nFitur topup saldo belum tersedia di versi ini.", {
    parse_mode: "HTML",
    reply_markup: mainKeyboard(config.adminTelegramIds.has(String(ctx.from?.id))),
  });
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

telegramBot.callbackQuery(/^product:([a-f\d]{24})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const product = await ProductModel.findOne({ _id: ctx.match[1], isActive: true }).lean();
  if (!product) return ctx.reply("Produk tidak tersedia.");

  const available = product.fulfillmentType === "CUSTOM" ? "Create by Order" : String(await getAvailableStock(String(product._id)));
  const bulk = product.bulkDiscounts?.length
    ? "\n\n🏷️ <b>Harga Grosir</b>\n" + product.bulkDiscounts.slice().sort((a, b) => a.minQty - b.minQty).map((tier) => "• ≥" + tier.minQty + " item → Rp" + tier.pricePerUnit.toLocaleString("id-ID") + "/item").join("\n")
    : "";
  const warranty = product.warrantyDuration ? "\n🛡️ <b>Garansi:</b> " + product.warrantyDuration + " " + product.warrantyUnit : "";
  const delivery = product.deliveryType === "DYNAMIC_API" ? "⚡ Dynamic API" : product.deliveryType === "FILE" ? "📁 File" : product.deliveryType === "MANUAL_PREORDER" ? "⏳ Manual / Pre-Order" : "🔑 Credential";

  const keyboard = new InlineKeyboard().text("🛒 Beli 1x", "buy:" + String(product._id) + ":1").text("🛒 Beli 2x", "buy:" + String(product._id) + ":2").row();
  const presets = [5, 10].filter((q) => product.fulfillmentType === "CUSTOM" || Number(available) >= q);
  for (const qty of presets) keyboard.text("🛒 Beli " + qty + "x", "buy:" + String(product._id) + ":" + qty);
  if (presets.length) keyboard.row();
  keyboard.text("➕ Keranjang 1x", "cart:add:" + String(product._id) + ":1").text("🛒 Lihat Keranjang", "cart:view").row().text("⬅️ Kategori", "shop");

  const text = [
    "📦 <b>" + escapeHtml(product.name) + "</b>",
    "━━━━━━━━━━━━━━━━━━━━",
    "",
    "📁 <b>Kategori:</b> " + escapeHtml(product.category || "Umum"),
    "💰 <b>Harga:</b> Rp" + product.price.toLocaleString("id-ID") + "/item",
    "📊 <b>Stok:</b> " + available,
    "🚚 <b>Delivery:</b> " + delivery,
    bulk,
    warranty,
    product.description ? "\n📝 <b>Deskripsi:</b>\n" + escapeHtml(product.description) : "",
    product.deliveryMessage ? "\n📨 <b>Info Pengiriman:</b>\n" + escapeHtml(product.deliveryMessage) : "",
  ].filter(Boolean).join("\n");

  await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
});

telegramBot.callbackQuery(/^cart:add:([a-f\d]{24}):(\d{1,3})$/, async (ctx) => {
  await ctx.answerCallbackQuery({ text: "Ditambahkan ke keranjang." });
  if (!ctx.from) return;
  const product = await ProductModel.findOne({ _id: ctx.match[1], isActive: true }).lean();
  if (!product) return ctx.reply("Produk tidak tersedia.");
  const quantity = Number(ctx.match[2]);
  if (!Number.isSafeInteger(quantity) || quantity < 1) return ctx.reply("Jumlah tidak valid.");
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return ctx.reply("Data user belum tersedia.");
  const cart = await getCart(String(user._id));
  const current = cart?.items.find((item) => String(item.productId) === String(product._id))?.quantity ?? 0;
  const nextQuantity = current + quantity;
  if (product.fulfillmentType !== "CUSTOM" && (await getAvailableStock(String(product._id))) < nextQuantity) return ctx.reply("Stok tidak cukup.");
  await setCartItem(String(user._id), String(product._id), nextQuantity);
  await ctx.reply("🛒 <b>KERANJANG</b>\n\n" + escapeHtml(product.name) + " × <b>" + nextQuantity + "</b> ditambahkan.", {
    parse_mode: "HTML",
    reply_markup: new InlineKeyboard().text("🛒 Lihat Keranjang", "cart:view").text("🛍️ Lanjut Belanja", "shop"),
  });
});

async function renderUserCart(ctx: Context, userId: string): Promise<void> {
  const cart = await getCart(userId);
  if (!cart?.items.length) {
    await ctx.reply("🛒 <b>KERANJANG KOSONG</b>\n\nBelum ada produk di keranjang.", { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("🛍️ Catalog", "shop").row().text("🏠 Menu", "main-menu") });
    return;
  }
  const ids = cart.items.map((item) => item.productId);
  const products = await ProductModel.find({ _id: { $in: ids }, isActive: true }).lean();
  const byId = new Map(products.map((p) => [String(p._id), p]));
  const lines = ["🛒 <b>KERANJANG BELANJA</b>", "━━━━━━━━━━━━━━━━━━━━", ""];
  const keyboard = new InlineKeyboard();
  let total = 0;
  for (const item of cart.items) {
    const product = byId.get(String(item.productId));
    if (!product) continue;
    const available = product.fulfillmentType === "CUSTOM" ? Number.MAX_SAFE_INTEGER : await getAvailableStock(String(product._id));
    const quantity = product.fulfillmentType === "CUSTOM" ? item.quantity : Math.min(item.quantity, available);
    if (quantity <= 0) continue;
    const unitPrice = getUnitPrice(product, quantity);
    const subtotal = unitPrice * quantity;
    total += subtotal;
    lines.push("📦 <b>" + escapeHtml(product.name) + "</b>", "   " + quantity + "x × Rp" + unitPrice.toLocaleString("id-ID") + " = <b>Rp" + subtotal.toLocaleString("id-ID") + "</b>", "   " + (product.fulfillmentType === "CUSTOM" ? "⚡ Create by Order" : "📊 Stok: " + available), "");
    keyboard.text("➖", "cart:set:" + product._id + ":" + Math.max(0, quantity - 1)).text("➕", "cart:set:" + product._id + ":" + (quantity + 1)).text("🗑️", "cart:set:" + product._id + ":0").row();
  }
  lines.push("━━━━━━━━━━━━━━━━━━━━", "💵 <b>Total: Rp" + total.toLocaleString("id-ID") + "</b>");
  keyboard.text("🛍️ Checkout", "cart:checkout").text("🗑️ Kosongkan", "cart:clear").row().text("⬅️ Catalog", "shop");
  await ctx.reply(lines.join("\n"), { parse_mode: "HTML", reply_markup: keyboard });
}

telegramBot.callbackQuery("cart:view", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return ctx.reply("Data user belum tersedia.");
  await renderUserCart(ctx, String(user._id));
});

telegramBot.callbackQuery(/^cart:set:([a-f\d]{24}):(\d{1,3})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return ctx.reply("Data user belum tersedia.");
  const product = await ProductModel.findOne({ _id: ctx.match[1], isActive: true }).lean();
  if (!product) return ctx.reply("Produk tidak tersedia.");
  const quantity = Number(ctx.match[2]);
  if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 999) return ctx.reply("Jumlah tidak valid.");
  if (quantity > 0 && product.fulfillmentType !== "CUSTOM") {
    const available = await getAvailableStock(String(product._id));
    if (quantity > available) return ctx.reply("Stok tidak cukup. Tersedia: " + available + ".");
  }
  await setCartItem(String(user._id), String(product._id), quantity);
  await renderUserCart(ctx, String(user._id));
});

telegramBot.callbackQuery("cart:checkout", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return ctx.reply("Data user belum tersedia.");
  const cart = await getCart(String(user._id));
  const first = cart?.items[0];
  if (!first) return ctx.reply("Keranjang kosong.");
  const product = await ProductModel.findOne({ _id: first.productId, isActive: true }).lean();
  if (!product) return ctx.reply("Produk di keranjang sudah tidak tersedia.");
  await ctx.reply("🧾 <b>CHECKOUT</b>\n\n" + escapeHtml(product.name) + " × " + first.quantity + "\n\nLanjutkan pembayaran untuk item ini?", {
    parse_mode: "HTML",
    reply_markup: new InlineKeyboard().text("💳 Bayar Sekarang", "buy:" + String(product._id) + ":" + first.quantity).row().text("⬅️ Keranjang", "cart:view"),
  });
});

telegramBot.callbackQuery("cart:clear", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (user) await clearCart(String(user._id));
  await ctx.reply("🗑️ Keranjang dikosongkan.", { reply_markup: mainKeyboard(config.adminTelegramIds.has(String(ctx.from.id))) });
});
telegramBot.callbackQuery(/^buy:([a-f\d]{24}):(\d{1,3})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const quantity = Number(ctx.match[2]);
  if (!Number.isSafeInteger(quantity) || quantity < 1) return ctx.reply("Stok atau jumlah tidak valid.");
  if (!ctx.from) return ctx.reply("Pengguna tidak teridentifikasi.");
  const telegramId = String(ctx.from.id);
  const idempotencyKey = `checkout:${telegramId}:${ctx.callbackQuery.id}`;
  const existing = await OrderModel.findOne({ idempotencyKey }).lean();
  if (existing) return ctx.reply(`Pesanan ${existing.orderNumber} sudah dibuat.`);
  const product = await ProductModel.findOne({ _id: ctx.match[1], isActive: true }).select("name price fulfillmentType bulkDiscounts").lean();
  if (!product) return ctx.reply("Produk tidak tersedia.");
  const applicableDiscount = (product.bulkDiscounts ?? []).filter((tier) => quantity >= tier.minQty).sort((a, b) => b.minQty - a.minQty)[0];
  const unitPrice = applicableDiscount?.pricePerUnit ?? product.price;
  const baseAmount = unitPrice * quantity;
  const existingAmounts = await PaymentModel.distinct("amount", { status: "PENDING", expiresAt: { $gt: new Date() } });
  const amount = allocateUniqueAmount(baseAmount, new Set(existingAmounts));
  const orderNumber = `ORD-${crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;
  const expiresAt = new Date(Date.now() + config.PAYMENT_EXPIRY_MINUTES * 60_000);
  const session = await mongoose.startSession();
  let checkout: { orderId: string; productName: string } | undefined;
  try {
    await session.withTransaction(async () => {
      let claimedProduct: { _id: typeof product._id; name: string; price: number; fulfillmentType: "STOCK" | "CUSTOM"; stock: string[] } | null = null;
      let reservedStock: string[] = [];
      if (product.fulfillmentType === "CUSTOM") {
        claimedProduct = await ProductModel.findOne({ _id: product._id, isActive: true, price: product.price }).select("name price fulfillmentType stock").session(session).lean();
        if (!claimedProduct) return;
      } else {
        const stockProduct = await ProductModel.findOneAndUpdate(
          { _id: product._id, isActive: true, price: product.price, fulfillmentType: "STOCK", $expr: { $gte: [{ $size: "$stock" }, quantity] } },
          [{ $set: { stock: { $slice: ["$stock", quantity, { $size: "$stock" }] } } }],
          { new: false, session },
        ).select("name price fulfillmentType stock").lean();
        if (!stockProduct) return;
        claimedProduct = stockProduct;
        reservedStock = reserveInventory(stockProduct.stock, quantity) ?? [];
        if (reservedStock.length !== quantity) return;
      }
      const user = await UserModel.findOne({ telegramId }).select("_id").session(session).lean();
      if (!user) throw new Error("Checkout user not found");
      const order = new OrderModel({
        orderNumber, userId: user._id,
        items: [{ productId: claimedProduct._id, name: claimedProduct.name, unitPrice, quantity }],
        reservedStock, subtotal: baseAmount, total: baseAmount, expiresAt, idempotencyKey,
      });
      await order.save({ session });
      const payment = new PaymentModel({
        orderId: order._id, provider: "gobiz", providerReference: orderNumber, merchantId: config.GOPAY_MERCHANT_ID,
        amount, baseAmount, uniqueCode: amount - baseAmount, expiresAt, qrisPayload: "", qrisImage: "",
      });
      await payment.save({ session });
      order.paymentId = payment._id;
      await order.save({ session });
      checkout = { orderId: String(order._id), productName: claimedProduct.name };
    });
  } finally { await session.endSession(); }
  if (!checkout) return ctx.reply("Stok atau jumlah tidak valid.");
  const completedCheckout = checkout;
  let invoice;
  try {
    invoice = await gateway.createInvoice({ amount, reference: orderNumber });
  } catch (error: unknown) {
    const failureSession = await mongoose.startSession();
    try {
      await failureSession.withTransaction(async () => {
        const failedOrder = await OrderModel.findOneAndUpdate({ _id: completedCheckout.orderId, status: "PENDING_PAYMENT" }, { $set: { status: "FAILED", reservedStock: [] } }, { new: false, session: failureSession }).select("+reservedStock items").lean();
        if (!failedOrder) return;
        await PaymentModel.updateOne({ orderId: completedCheckout.orderId, status: "PENDING" }, { $set: { status: "CANCELLED" } }, { session: failureSession });
        const productId = failedOrder.items[0]?.productId;
        if (productId && failedOrder.reservedStock.length > 0) {
          await ProductModel.updateOne({ _id: productId }, { $push: { stock: { $each: restoreInventory([], failedOrder.reservedStock) } } }, { session: failureSession });
        }
      });
    } finally { await failureSession.endSession(); }
    throw error;
  }
  await PaymentModel.updateOne({ orderId: completedCheckout.orderId }, { $set: { expiresAt: invoice.expiresAt, qrisImage: invoice.imageDataUri } });
  await ctx.replyWithPhoto(new InputFile(Buffer.from(invoice.imageDataUri.split(",")[1] ?? "", "base64"), "qris.png"), {
    caption: `🛒 ORDER DETAILS\n\nOrder ID: #${orderNumber}\nProduct: ${checkout.productName}\nQuantity: ${quantity}\nPrice: Rp${unitPrice.toLocaleString("id-ID")} / item\nTotal: Rp${baseAmount.toLocaleString("id-ID")}\n\nTransfer tepat Rp${amount.toLocaleString("id-ID")} via QRIS. Selisih kode unik menjadi saldo toko.\nBerlaku 15 menit.`,
    reply_markup: new InlineKeyboard().text("Cek Transaksi", "orders"),
  });
});
telegramBot.callbackQuery("orders", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return ctx.reply("Belum ada pesanan.");
  const orders = await OrderModel.find({ userId: user._id }).sort({ createdAt: -1 }).limit(10).lean();
  if (!orders.length) return void await ctx.reply("Belum ada pesanan.", { reply_markup: mainKeyboard() });
  const keyboard = new InlineKeyboard();
  for (const order of orders) keyboard.text("#" + order.orderNumber + " · " + order.status, "order:" + String(order._id)).row();
  await ctx.reply(orders.map((order) => `#${order.orderNumber} · ${order.status} · Rp${order.total.toLocaleString("id-ID")}`).join("\n"), { reply_markup: keyboard });
});
telegramBot.callbackQuery(/^order:([a-f\d]{24})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  const order = user ? await OrderModel.findOne({ _id: ctx.match[1], userId: user._id }).lean() : null;
  if (!order) return ctx.reply("Order tidak ditemukan.");
  const item = order.items[0];
  const keyboard = new InlineKeyboard().text("🛡️ Ajukan Garansi", "claim:" + String(order._id)).row().text("⬅️ Riwayat", "orders");
  await ctx.reply(["🧾 <b>ORDER DETAIL</b>","", "Order: <code>" + order.orderNumber + "</code>","Status: <b>" + order.status + "</b>","Produk: " + item?.name,"Qty: " + item?.quantity,"Total: Rp" + order.total.toLocaleString("id-ID")].join("\n"), { parse_mode: "HTML", reply_markup: keyboard });
});

telegramBot.callbackQuery(/^claim:([a-f\d]{24})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  const order = user ? await OrderModel.findOne({ _id: ctx.match[1], userId: user._id }).lean() : null;
  if (!order || !order.items[0]) return ctx.reply("Order tidak ditemukan.");
  ctx.session.userAction = { type: "warranty_claim", orderId: String(order._id), productId: String(order.items[0].productId) };
  await ctx.reply("🛡️ Kirim alasan klaim garansi dalam pesan berikutnya.");
});

telegramBot.on("message:text", async (ctx, next) => {
  if (!ctx.session.userAction || !ctx.from) return next();
  const action = ctx.session.userAction;
  if (action.type !== "warranty_claim") return;
  ctx.session.userAction = undefined;
  try {
    await createWarrantyClaim({ orderId: action.orderId, userId: String((await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean())?._id ?? ""), productId: action.productId, reason: ctx.message.text });
    await ctx.reply("✅ Klaim garansi berhasil diajukan. Admin akan memprosesnya.");
  } catch (error) {
    await ctx.reply("❌ Gagal mengajukan garansi: " + (error instanceof Error ? error.message : "unknown"));
  }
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
registerVpsUser(telegramBot, queues["vps-install"]);
registerAdminPanel(telegramBot);

telegramBot.catch(async (error) => {
  const updateId = error.ctx.update.update_id;
  await AuditLogModel.create({ actorId: "system", action: "BOT_HANDLER_ERROR", resource: "telegram-update", resourceId: String(updateId), metadata: {} }).catch(() => undefined);
});

export { telegramBot, redis, queues, gateway };
