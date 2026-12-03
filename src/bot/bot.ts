import { Bot, InlineKeyboard, InputFile, type Context } from "grammy";
import mongoose from "mongoose";
import { loadConfig } from "../config/env.js";
import { UserModel, ProductModel, OrderModel, PaymentModel, AuditLogModel } from "../database/models/index.js";
import { GoBizGateway } from "../integrations/payment/gobiz.js";
import { allocateUniqueAmount } from "../modules/payments/settlement.js";
import { reserveInventory, restoreInventory } from "../modules/orders/inventory-reservation.js";
import { adminOnly, writeAdminAudit } from "../modules/admin/auth.js";
import { parseProductInput, parseStockInput } from "../modules/admin/input.js";
import { createQueues, createRedisConnection } from "../workers/queues/index.js";

const config = loadConfig();
const telegramBot = new Bot<Context>(config.BOT_TOKEN);
const redis = createRedisConnection(config.REDIS_URL);
const queues = createQueues(redis);
const gateway = new GoBizGateway({
  merchantId: config.GOPAY_MERCHANT_ID,
  staticPayload: config.QRIS_STATIC_PAYLOAD ?? "",
  accessToken: async () => config.GOPAY_ACCESS_TOKEN ?? "",
});

telegramBot.use(async (ctx, next) => {
  const user = ctx.from;
  if (!user) return;
  await UserModel.updateOne({ telegramId: String(user.id) }, { $set: { username: user.username, firstName: user.first_name, lastName: user.last_name } }, { upsert: true, setDefaultsOnInsert: true });
  await next();
});

async function showCatalog(ctx: Context): Promise<void> {
  const products = await ProductModel.find({ isActive: true }).select("name description price stock").limit(50).lean();
  if (products.length === 0) {
    await ctx.reply("Belum ada produk yang tersedia.", { reply_markup: mainKeyboard() });
    return;
  }
  const keyboard = new InlineKeyboard();
  for (const product of products) keyboard.text(`${product.name} · Rp${product.price.toLocaleString("id-ID")}`, `product:${String(product._id)}`).row();
  await ctx.reply("Pilih produk:", { reply_markup: keyboard });
}

function mainKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text("Beli Produk", "shop").text("Pesanan Saya", "orders").row()
    .text("Cek Transaksi", "check").text("Bantuan", "help").row()
    .text("Hubungi Admin", "admin-contact");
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
  const accountType = from.is_bot ? "Bot" : "User";
  const premium = from.is_premium ? "Ya ⭐" : "Tidak";
  const chatType = ctx.chat?.type ?? "private";
  const balance = `Rp${user.balance.toLocaleString("id-ID")}`;
  const databaseId = String(user._id);

  const text =
    `👤 <b>INFORMASI USER</b>\\n` +
    `━━━━━━━━━━━━━━━━━━━━\\n\\n` +
    `🪪 <b>Telegram ID</b>    <code>${telegramId}</code>\\n` +
    `💬 <b>Chat ID</b>        <code>${ctx.chat?.id ?? "—"}</code>\\n` +
    `📛 <b>Nama</b>           ${fullName}\\n` +
    `🔗 <b>Username</b>       ${username}\\n` +
    `🌐 <b>Bahasa</b>         ${language}\\n` +
    `🤖 <b>Tipe akun</b>      ${accountType}\\n` +
    `⭐ <b>Premium</b>        ${premium}\\n` +
    `💬 <b>Tipe chat</b>      ${chatType}\\n` +
    `🗄️ <b>Database ID</b>    <code>${databaseId}</code>\\n\\n` +
    `📊 <b>DATA TOKO</b>\\n` +
    `━━━━━━━━━━━━━━━━━━━━\\n\\n` +
    `💰 <b>Saldo</b>          ${balance}\\n` +
    `🛒 <b>Total pesanan</b>  ${totalOrders}\\n` +
    `\\n<i>Data di atas diambil dari akun Telegram yang mengirim /start.</i>`;

  await ctx.reply(text, {
    parse_mode: "HTML",
    reply_markup: mainKeyboard(),
  });
});
telegramBot.callbackQuery("shop", async (ctx) => { await ctx.answerCallbackQuery(); await showCatalog(ctx); });
telegramBot.callbackQuery(/^product:([a-f\d]{24})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const product = await ProductModel.findOne({ _id: ctx.match[1], isActive: true }).lean();
  if (!product) return ctx.reply("Produk tidak tersedia.");
  const keyboard = new InlineKeyboard().text("Beli 1", `buy:${String(product._id)}:1`).text("Beli 2", `buy:${String(product._id)}:2`).row().text("Kembali", "shop");
  await ctx.reply(`${product.name}\n${product.description}\nHarga: Rp${product.price.toLocaleString("id-ID")}\nStok: ${product.stock.length}`, { reply_markup: keyboard });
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
  const product = await ProductModel.findOne({ _id: ctx.match[1], isActive: true }).select("name price").lean();
  if (!product) return ctx.reply("Stok atau jumlah tidak valid.");
  const baseAmount = product.price * quantity;
  const existingAmounts = await PaymentModel.distinct("amount", { status: "PENDING", expiresAt: { $gt: new Date() } });
  const amount = allocateUniqueAmount(baseAmount, new Set(existingAmounts));
  const orderNumber = `ORD-${crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;
  const expiresAt = new Date(Date.now() + config.PAYMENT_EXPIRY_MINUTES * 60_000);
  const session = await mongoose.startSession();
  let checkout: { orderId: string; productName: string } | undefined;
  try {
    await session.withTransaction(async () => {
      checkout = undefined;
      const claimedProduct = await ProductModel.findOneAndUpdate(
        { _id: product._id, isActive: true, price: product.price, $expr: { $gte: [{ $size: "$stock" }, quantity] } },
        [{ $set: { stock: { $slice: ["$stock", quantity, { $size: "$stock" }] } } }],
        { new: false, session },
      ).select("name price stock").lean();
      if (!claimedProduct) return;
      const reservedStock = reserveInventory(claimedProduct.stock, quantity);
      if (!reservedStock) return;
      const user = await UserModel.findOne({ telegramId }).select("_id").session(session).lean();
      if (!user) throw new Error("Checkout user not found");
      const order = new OrderModel({
        orderNumber,
        userId: user._id,
        items: [{ productId: claimedProduct._id, name: claimedProduct.name, unitPrice: claimedProduct.price, quantity }],
        reservedStock,
        subtotal: baseAmount,
        total: baseAmount,
        expiresAt,
        idempotencyKey,
      });
      await order.save({ session });
      const payment = new PaymentModel({
        orderId: order._id,
        provider: "gobiz",
        providerReference: orderNumber,
        merchantId: config.GOPAY_MERCHANT_ID,
        amount,
        baseAmount,
        uniqueCode: amount - baseAmount,
        expiresAt,
        qrisPayload: "",
        qrisImage: "",
      });
      await payment.save({ session });
      order.paymentId = payment._id;
      await order.save({ session });
      checkout = { orderId: String(order._id), productName: claimedProduct.name };
    });
  } finally {
    await session.endSession();
  }
  if (!checkout) return ctx.reply("Stok atau jumlah tidak valid.");
  const completedCheckout = checkout;
  let invoice;
  try {
    invoice = await gateway.createInvoice({ amount, reference: orderNumber });
  } catch (error: unknown) {
    const failureSession = await mongoose.startSession();
    try {
      await failureSession.withTransaction(async () => {
        const failedOrder = await OrderModel.findOneAndUpdate(
          { _id: completedCheckout.orderId, status: "PENDING_PAYMENT" },
          { $set: { status: "FAILED", reservedStock: [] } },
          { new: false, session: failureSession },
        ).select("+reservedStock items").lean();
        if (!failedOrder) return;
        await PaymentModel.updateOne({ orderId: completedCheckout.orderId, status: "PENDING" }, { $set: { status: "CANCELLED" } }, { session: failureSession });
        const productId = failedOrder.items[0]?.productId;
        if (productId && failedOrder.reservedStock.length > 0) {
          await ProductModel.updateOne(
            { _id: productId },
            { $push: { stock: { $each: restoreInventory([], failedOrder.reservedStock) } } },
            { session: failureSession },
          );
        }
      });
    } finally {
      await failureSession.endSession();
    }
    throw error;
  }
  await PaymentModel.updateOne({ orderId: completedCheckout.orderId }, { $set: { expiresAt: invoice.expiresAt, qrisImage: invoice.imageDataUri } });
  await ctx.replyWithPhoto(new InputFile(Buffer.from(invoice.imageDataUri.split(",")[1] ?? "", "base64"), "qris.png"), { caption: `🛒 ORDER DETAILS\n\nOrder ID: #${orderNumber}\nProduct: ${checkout.productName}\nQuantity: ${quantity}\nPrice: Rp${product.price.toLocaleString("id-ID")}\nTotal: Rp${baseAmount.toLocaleString("id-ID")}\n\nTransfer tepat Rp${amount.toLocaleString("id-ID")} via QRIS. Selisih kode unik menjadi saldo toko.\nBerlaku 15 menit.`, reply_markup: new InlineKeyboard().text("Cek Transaksi", "orders") });
});
telegramBot.callbackQuery("orders", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await UserModel.findOne({ telegramId: String(ctx.from.id) }).select("_id").lean();
  if (!user) return ctx.reply("Belum ada pesanan.");
  const orders = await OrderModel.find({ userId: user._id }).sort({ createdAt: -1 }).limit(10).lean();
  await ctx.reply(orders.length ? orders.map((order) => `#${order.orderNumber} · ${order.status} · Rp${order.total.toLocaleString("id-ID")}`).join("\n") : "Belum ada pesanan.", { reply_markup: mainKeyboard() });
});
telegramBot.callbackQuery("check", async (ctx) => { await ctx.answerCallbackQuery(); if (!ctx.from) return; await ctx.reply("Status pesanan Anda diperbarui otomatis setelah settlement GoBiz terverifikasi."); });
telegramBot.command("check", async (ctx) => { await ctx.reply("Status pembayaran diperiksa otomatis dari settlement GoBiz yang terverifikasi."); });
telegramBot.callbackQuery("help", async (ctx) => { await ctx.answerCallbackQuery(); await ctx.reply("Pilih produk, pastikan detail pesanan, lalu bayar melalui QRIS sebelum masa berlaku habis."); });
telegramBot.callbackQuery("admin-contact", async (ctx) => { await ctx.answerCallbackQuery(); await ctx.reply(config.ADMIN_CONTACT || "Hubungi admin toko untuk bantuan."); });
telegramBot.command("admin", adminOnly, async (ctx) => {
  if (!ctx.from) return;
  const [orders, users, products, paid, failed] = await Promise.all([OrderModel.countDocuments(), UserModel.countDocuments(), ProductModel.countDocuments(), OrderModel.countDocuments({ status: "PAID" }), OrderModel.countDocuments({ status: "FAILED" })]);
  await writeAdminAudit({ actorId: String(ctx.from.id), action: "ADMIN_DASHBOARD_VIEW", resource: "admin", resourceId: String(ctx.from.id) });
  await ctx.reply(`Dashboard\nPelanggan: ${users}\nProduk: ${products}\nPesanan: ${orders}\nMenunggu fulfillment: ${paid}\nGagal: ${failed}`);
});
telegramBot.command("products", adminOnly, async (ctx) => {
  const products = await ProductModel.find().select("name price isActive stock").limit(30).lean();
  await ctx.reply(products.map((product) => `${String(product._id)} | ${product.name} | Rp${product.price} | ${product.isActive ? "aktif" : "nonaktif"} | stok ${product.stock.length}`).join("\n") || "Katalog kosong.");
});
telegramBot.command("addproduct", adminOnly, async (ctx) => {
  if (!ctx.from) return;
  const input = parseProductInput(ctx.match);
  if (!input) return ctx.reply("Format: /addproduct harga | nama | deskripsi (harga bilangan bulat positif).");
  const product = await ProductModel.create(input);
  await writeAdminAudit({ actorId: String(ctx.from.id), action: "PRODUCT_CREATE", resource: "product", resourceId: String(product._id), metadata: { name: product.name, price: product.price } });
  await ctx.reply(`Produk dibuat: ${product.name} · Rp${product.price.toLocaleString("id-ID")} · ID ${String(product._id)}`);
});
telegramBot.command("addstock", adminOnly, async (ctx) => {
  if (!ctx.from) return;
  const input = parseStockInput(ctx.match);
  if (!input) return ctx.reply("Format: /addstock <ID produk> lalu satu item stok per baris (maksimal 100).");
  const product = await ProductModel.findByIdAndUpdate(input.productId, { $push: { stock: { $each: input.items } } }, { new: true }).select("name stock");
  if (!product) return ctx.reply("Produk tidak ditemukan.");
  await writeAdminAudit({ actorId: String(ctx.from.id), action: "PRODUCT_STOCK_ADD", resource: "product", resourceId: input.productId, metadata: { count: input.items.length } });
  await ctx.reply(`${input.items.length} item ditambahkan ke ${product.name}. Stok: ${product.stock.length}.`);
});
telegramBot.command("setproduct", adminOnly, async (ctx) => {
  if (!ctx.from) return;
  const [rawId, state, ...extra] = ctx.match.trim().split(/\s+/);
  const id = rawId ?? "";
  if (extra.length || !/^[a-f\d]{24}$/i.test(id) || !["on", "off"].includes(state ?? "")) return ctx.reply("Format: /setproduct <ID produk> on|off");
  const product = await ProductModel.findByIdAndUpdate(id, { $set: { isActive: state === "on" } }, { new: true }).select("name isActive");
  if (!product) return ctx.reply("Produk tidak ditemukan.");
  await writeAdminAudit({ actorId: String(ctx.from.id), action: "PRODUCT_STATUS_CHANGE", resource: "product", resourceId: id, metadata: { isActive: product.isActive } });
  await ctx.reply(`${product.name}: ${product.isActive ? "aktif" : "nonaktif"}.`);
});
telegramBot.command("transactions", adminOnly, async (ctx) => {
  const id = ctx.match.trim();
  if (id && !/^(ORD-[A-F0-9]{8}|[a-f\d]{24})$/i.test(id)) return ctx.reply("Order ID tidak valid.");
  const orders = await OrderModel.find(id ? { $or: [{ orderNumber: id }, { _id: id }] } : {}).sort({ createdAt: -1 }).limit(20).lean();
  await ctx.reply(orders.map((order) => `#${order.orderNumber} · ${order.status} · Rp${order.total}`).join("\n") || "Tidak ada transaksi.");
});
telegramBot.catch(async (error) => {
  const updateId = error.ctx.update.update_id;
  await AuditLogModel.create({ actorId: "system", action: "BOT_HANDLER_ERROR", resource: "telegram-update", resourceId: String(updateId), metadata: {} }).catch(() => undefined);
});

export { telegramBot, redis, queues, gateway };
