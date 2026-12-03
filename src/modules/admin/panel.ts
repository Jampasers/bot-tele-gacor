import { InlineKeyboard, type Context, type SessionFlavor } from "grammy";
import { AuditLogModel, OrderModel, ProductModel, UserModel } from "../../database/models/index.js";
import { adminOnly, writeAdminAudit } from "./auth.js";
import { parseProductInput, parseStockInput } from "./input.js";

export type AdminPanelAction =
  | { type: "add_product" }
  | { type: "edit_product"; productId: string }
  | { type: "add_stock"; productId: string }
  | { type: "remove_stock"; productId: string }
  | { type: "clear_stock"; productId: string }
  | { type: "delete_product"; productId: string }
  | { type: "restore_product"; productId: string }
  | { type: "set_status"; productId: string; active: boolean }
  | { type: "search_product" }
  | { type: "search_order" };

export interface AdminSession {
  adminAction?: AdminPanelAction;
}

export type AdminContext = Context & SessionFlavor<AdminSession>;

const productIdPattern = /^[a-f\d]{24}$/i;

function mainKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("📦 Products", "panel:products")
    .text("➕ Add Product", "panel:add")
    .row()
    .text("🧾 Transactions", "panel:transactions")
    .text("👥 Users", "panel:users")
    .row()
    .text("📋 Audit Log", "panel:audit")
    .text("🔎 Search Product", "panel:search")
    .row()
    .text("🔄 Refresh", "panel:home");
}

function backKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("⬅️ Panel", "panel:home")
    .text("📦 Products", "panel:products");
}

function productActions(productId: string, active: boolean): InlineKeyboard {
  return new InlineKeyboard()
    .text("✏️ Edit", "panel:edit:" + productId)
    .text("📥 Add Stock", "panel:stock:add:" + productId)
    .row()
    .text("📤 Remove Stock", "panel:stock:remove:" + productId)
    .text("📊 Stock", "panel:stock:view:" + productId)
    .row()
    .text("🧹 Clear Stock", "panel:stock:clear:" + productId)
    .text(active ? "🔴 Disable" : "🟢 Enable", "panel:status:" + (active ? "off:" : "on:") + productId)
    .row()
    .text(active ? "🗑️ Disable Product" : "♻️ Restore Product", "panel:" + (active ? "delete:" : "restore:") + productId)
    .row()
    .text("⬅️ Products", "panel:products")
    .text("🏠 Panel", "panel:home");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function renderHome(ctx: AdminContext, edit = false): Promise<void> {
  const [users, products, orders, pending, paid, failed] = await Promise.all([
    UserModel.countDocuments(),
    ProductModel.countDocuments(),
    OrderModel.countDocuments(),
    OrderModel.countDocuments({ status: "PENDING_PAYMENT" }),
    OrderModel.countDocuments({ status: "PAID" }),
    OrderModel.countDocuments({ status: "FAILED" }),
  ]);

  const text = [
    "🛠️ <b>ADMIN PANEL</b>",
    "━━━━━━━━━━━━━━━━━━━━",
    "",
    "👥 Users        <b>" + users + "</b>",
    "📦 Products     <b>" + products + "</b>",
    "🧾 Orders       <b>" + orders + "</b>",
    "⏳ Pending      <b>" + pending + "</b>",
    "✅ Paid         <b>" + paid + "</b>",
    "❌ Failed       <b>" + failed + "</b>",
    "",
    "Semua aksi di bawah menggunakan admin guard.",
  ].join("\n");

  if (edit && ctx.callbackQuery?.message) {
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: mainKeyboard() });
  } else {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: mainKeyboard() });
  }
}

async function renderProducts(ctx: AdminContext, edit = false): Promise<void> {
  const products = await ProductModel.find()
    .select("name price isActive stock")
    .sort({ createdAt: -1 })
    .limit(30)
    .lean();

  const rows = products.map((product, index) => {
    const label =
      (product.isActive ? "🟢" : "🔴") +
      " " +
      (index + 1) +
      ". " +
      escapeHtml(product.name) +
      " · Rp" +
      product.price.toLocaleString("id-ID") +
      " · " +
      product.stock.length +
      " stok";

    return { id: String(product._id), label };
  });

  const keyboard = new InlineKeyboard();
  for (const row of rows) {
    keyboard.text(row.label.slice(0, 64), "panel:product:" + row.id).row();
  }
  keyboard
    .text("➕ Add Product", "panel:add")
    .text("🔎 Search", "panel:search")
    .row()
    .text("⬅️ Panel", "panel:home");

  const text = [
    "📦 <b>PRODUCT MANAGEMENT</b>",
    "━━━━━━━━━━━━━━━━━━━━",
    "",
    rows.length ? "Pilih produk:" : "Belum ada produk.",
    "",
    "Total ditampilkan: <b>" + rows.length + "</b>",
  ].join("\n");

  if (edit && ctx.callbackQuery?.message) {
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: keyboard });
  } else {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
  }
}

async function renderProduct(ctx: AdminContext, id: string, edit = false): Promise<void> {
  if (!productIdPattern.test(id)) {
    await ctx.reply("ID produk tidak valid.");
    return;
  }

  const product = await ProductModel.findById(id)
    .select("name description price isActive provider providerProductId stock createdAt updatedAt")
    .lean();

  if (!product) {
    await ctx.reply("Produk tidak ditemukan.");
    return;
  }

  const text = [
    "📦 <b>PRODUCT DETAIL</b>",
    "━━━━━━━━━━━━━━━━━━━━",
    "",
    "🆔 <code>" + product._id + "</code>",
    "🏷️ <b>" + escapeHtml(product.name) + "</b>",
    "💰 Rp" + product.price.toLocaleString("id-ID"),
    "📊 Status: " + (product.isActive ? "🟢 Aktif" : "🔴 Nonaktif"),
    "📦 Stok: <b>" + product.stock.length + "</b>",
    "🔌 Provider: " + escapeHtml(product.provider),
    "🔗 Provider ID: " + escapeHtml(product.providerProductId ?? "—"),
    "",
    escapeHtml(product.description || "Tanpa deskripsi."),
    "",
    "Dibuat: " + product.createdAt.toISOString(),
    "Diubah: " + product.updatedAt.toISOString(),
  ].join("\n");

  const keyboard = productActions(id, product.isActive);
  if (edit && ctx.callbackQuery?.message) {
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: keyboard });
  } else {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
  }
}

async function renderTransactions(ctx: AdminContext, edit = false): Promise<void> {
  const orders = await OrderModel.find()
    .select("orderNumber status total userId createdAt")
    .sort({ createdAt: -1 })
    .limit(20)
    .lean();

  const orderLines = orders.length
    ? orders.map((order) => "#" + order.orderNumber + " · " + order.status + " · Rp" + order.total.toLocaleString("id-ID"))
    : ["Belum ada transaksi."];

  const text = [
    "🧾 <b>TRANSACTIONS</b>",
    "━━━━━━━━━━━━━━━━━━━━",
    "",
    ...orderLines,
  ].join("\n");

  const keyboard = new InlineKeyboard()
    .text("🔎 Cari Order", "panel:searchorder")
    .row()
    .text("⬅️ Panel", "panel:home");

  if (edit && ctx.callbackQuery?.message) {
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: keyboard });
  } else {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
  }
}

async function renderUsers(ctx: AdminContext, edit = false): Promise<void> {
  const [total, users] = await Promise.all([
    UserModel.countDocuments(),
    UserModel.find()
      .select("telegramId username firstName lastName balance createdAt")
      .sort({ createdAt: -1 })
      .limit(20)
      .lean(),
  ]);

  const text = [
    "👥 <b>USERS</b>",
    "━━━━━━━━━━━━━━━━━━━━",
    "",
    "Total: <b>" + total + "</b>",
    "",
    ...users.map(
      (user) =>
        "<code>" +
        escapeHtml(user.telegramId) +
        "</code> · " +
        escapeHtml(user.username ? "@" + user.username : user.firstName) +
        " · Rp" +
        user.balance.toLocaleString("id-ID"),
    ),
  ].join("\n");

  if (edit && ctx.callbackQuery?.message) {
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: backKeyboard() });
  } else {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: backKeyboard() });
  }
}

async function renderAudit(ctx: AdminContext, edit = false): Promise<void> {
  const logs = await AuditLogModel.find().sort({ createdAt: -1 }).limit(30).lean();

  const text = [
    "📋 <b>AUDIT LOG</b>",
    "━━━━━━━━━━━━━━━━━━━━",
    "",
    ...(logs.length
      ? logs.map(
          (log) =>
            (log.createdAt?.toISOString() ?? "—") +
            " · <code>" +
            escapeHtml(log.actorId) +
            "</code> · " +
            escapeHtml(log.action) +
            " · " +
            escapeHtml(log.resource) +
            "/" +
            escapeHtml(log.resourceId),
        )
      : ["Audit log kosong."]),
  ].join("\n");

  if (edit && ctx.callbackQuery?.message) {
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: backKeyboard() });
  } else {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: backKeyboard() });
  }
}

async function ask(ctx: AdminContext, action: AdminPanelAction, text: string): Promise<void> {
  ctx.session.adminAction = action;
  await ctx.reply(text, {
    parse_mode: "HTML",
    reply_markup: new InlineKeyboard().text("❌ Cancel", "panel:cancel"),
  });
}

async function handleAction(ctx: AdminContext, input: string): Promise<boolean> {
  const action = ctx.session.adminAction;
  if (!action) return false;

  ctx.session.adminAction = undefined;

  if (action.type === "add_product") {
    const parsed = parseProductInput(input);
    if (!parsed) {
      await ctx.reply("Format salah.\n\n<code>harga | nama | deskripsi</code>", { parse_mode: "HTML" });
      ctx.session.adminAction = action;
      return true;
    }

    const product = await ProductModel.create(parsed);
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PRODUCT_CREATE",
      resource: "product",
      resourceId: String(product._id),
      metadata: { price: product.price, name: product.name },
    });

    await ctx.reply("✅ Produk berhasil dibuat.\n\n<code>" + product._id + "</code> · " + escapeHtml(product.name), {
      parse_mode: "HTML",
      reply_markup: productActions(String(product._id), true),
    });
    return true;
  }

  if (action.type === "edit_product") {
    const parts = input.split("|");
    const price = Number(parts[0]?.trim());
    const name = parts[1]?.trim() ?? "";
    const description = parts.slice(2).join("|").trim();

    if (!Number.isSafeInteger(price) || price < 1 || !name || name.length > 100 || description.length > 500) {
      await ctx.reply("Format salah.\n\n<code>harga | nama | deskripsi</code>", { parse_mode: "HTML" });
      ctx.session.adminAction = action;
      return true;
    }

    const product = await ProductModel.findByIdAndUpdate(
      action.productId,
      { $set: { price, name, description } },
      { new: true, runValidators: true },
    ).select("name price isActive stock");

    if (!product) {
      await ctx.reply("Produk tidak ditemukan.");
      return true;
    }

    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PRODUCT_UPDATE",
      resource: "product",
      resourceId: action.productId,
      metadata: { price, name },
    });

    await ctx.reply("✅ Produk diperbarui.", { reply_markup: productActions(action.productId, product.isActive) });
    return true;
  }

  if (action.type === "add_stock") {
    const parsed = parseStockInput(action.productId + "\n" + input);
    if (!parsed) {
      await ctx.reply("Stok tidak valid. Kirim satu item per baris, maksimal 100 item.");
      ctx.session.adminAction = action;
      return true;
    }

    const product = await ProductModel.findByIdAndUpdate(
      action.productId,
      { $push: { stock: { $each: parsed.items } } },
      { new: true, runValidators: true },
    ).select("name stock isActive");

    if (!product) {
      await ctx.reply("Produk tidak ditemukan.");
      return true;
    }

    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PRODUCT_STOCK_ADD",
      resource: "product",
      resourceId: action.productId,
      metadata: { count: parsed.items.length },
    });

    await ctx.reply(
      "✅ " + parsed.items.length + " item stok ditambahkan.\nStok sekarang: <b>" + product.stock.length + "</b>.",
      { parse_mode: "HTML", reply_markup: productActions(action.productId, product.isActive) },
    );
    return true;
  }

  if (action.type === "remove_stock") {
    const count = Number(input.trim());
    if (!Number.isSafeInteger(count) || count < 1 || count > 1000) {
      await ctx.reply("Kirim jumlah stok yang valid, misalnya <code>5</code>.", { parse_mode: "HTML" });
      ctx.session.adminAction = action;
      return true;
    }

    const product = await ProductModel.findById(action.productId).select("name stock isActive").lean();
    if (!product) {
      await ctx.reply("Produk tidak ditemukan.");
      return true;
    }
    if (product.stock.length < count) {
      await ctx.reply("Stok tidak cukup. Tersedia: " + product.stock.length + ".");
      ctx.session.adminAction = action;
      return true;
    }

    await ProductModel.updateOne(
      { _id: action.productId },
      { $set: { stock: product.stock.slice(0, product.stock.length - count) } },
    );

    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PRODUCT_STOCK_REMOVE",
      resource: "product",
      resourceId: action.productId,
      metadata: { count },
    });

    await ctx.reply("🧹 " + count + " item stok dihapus.", {
      reply_markup: productActions(action.productId, product.isActive),
    });
    return true;
  }

  if (action.type === "search_product") {
    const query = input.trim();
    if (!query || query.length > 100) {
      await ctx.reply("Keyword tidak valid.");
      ctx.session.adminAction = action;
      return true;
    }

    const escaped = query.replace(/[.*+?^()|[\]\\]/g, "\\$&");
    const regex = new RegExp(escaped, "i");
    const products = await ProductModel.find({
      $or: [{ name: regex }, { description: regex }, { providerProductId: regex }],
    })
      .select("name price isActive stock")
      .limit(30)
      .lean();

    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PRODUCT_SEARCH",
      resource: "product",
      resourceId: "search",
      metadata: { query },
    });

    const keyboard = new InlineKeyboard();
    for (const product of products) {
      keyboard.text(
        (product.isActive ? "🟢 " : "🔴 ") + product.name.slice(0, 45),
        "panel:product:" + String(product._id),
      ).row();
    }
    keyboard.text("⬅️ Products", "panel:products");

    await ctx.reply(
      products.length
        ? "🔎 <b>HASIL PENCARIAN</b>\n\n" + products.map(
            (product) =>
              "• " +
              escapeHtml(product.name) +
              " · Rp" +
              product.price.toLocaleString("id-ID") +
              " · stok " +
              product.stock.length,
          ).join("\n")
        : "Produk tidak ditemukan.",
      { parse_mode: "HTML", reply_markup: keyboard },
    );
    return true;
  }

  if (action.type === "search_order") {
    const query = input.trim();
    const order = await OrderModel.findOne({
      $or: [{ orderNumber: query }, ...(productIdPattern.test(query) ? [{ _id: query }] : [])],
    }).lean();

    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "ORDER_SEARCH",
      resource: "order",
      resourceId: query || "search",
    });

    await ctx.reply(
      order
        ? [
            "🧾 <b>ORDER DETAIL</b>",
            "",
            "Order: <code>" + order.orderNumber + "</code>",
            "Status: <b>" + order.status + "</b>",
            "Total: Rp" + order.total.toLocaleString("id-ID"),
            "User ID: <code>" + order.userId + "</code>",
            "Dibuat: " + order.createdAt.toISOString(),
          ].join("\n")
        : "Order tidak ditemukan.",
      { parse_mode: "HTML", reply_markup: backKeyboard() },
    );
    return true;
  }

  return false;
}

export function registerAdminPanel(bot: {
  command: (...args: any[]) => unknown;
  callbackQuery: (...args: any[]) => unknown;
  on: (...args: any[]) => unknown;
}): void {
  bot.command("panel", adminOnly, async (ctx: AdminContext) => {
    if (!ctx.from) return;
    await writeAdminAudit({
      actorId: String(ctx.from.id),
      action: "ADMIN_PANEL_VIEW",
      resource: "admin",
      resourceId: String(ctx.from.id),
    });
    await renderHome(ctx);
  });

  bot.callbackQuery("panel:home", adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery();
    await renderHome(ctx, true);
  });

  bot.callbackQuery("panel:products", adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery();
    await renderProducts(ctx, true);
  });

  bot.callbackQuery("panel:transactions", adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery();
    await renderTransactions(ctx, true);
  });

  bot.callbackQuery("panel:users", adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery();
    await renderUsers(ctx, true);
  });

  bot.callbackQuery("panel:audit", adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery();
    await renderAudit(ctx, true);
  });

  bot.callbackQuery("panel:add", adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "add_product" }, [
      "➕ <b>ADD PRODUCT</b>",
      "",
      "Kirim dalam format:",
      "<code>harga | nama | deskripsi</code>",
      "",
      "Contoh:",
      "<code>15000 | ChatGPT Plus | 1 bulan</code>",
    ].join("\n"));
  });

  bot.callbackQuery("panel:search", adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "search_product" }, "🔎 Kirim nama/keyword produk yang ingin dicari.");
  });

  bot.callbackQuery("panel:searchorder", adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "search_order" }, "🔎 Kirim Order ID atau MongoDB ObjectId.");
  });

  bot.callbackQuery("panel:cancel", adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery({ text: "Dibatalkan." });
    ctx.session.adminAction = undefined;
    await renderHome(ctx);
  });

  bot.callbackQuery(/^panel:product:([a-f\d]{24})$/i, adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery();
    await renderProduct(ctx, ctx.match[1], true);
  });

  bot.callbackQuery(/^panel:edit:([a-f\d]{24})$/i, adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery();
    const id = ctx.match[1];
    if (!id) return;
    await ask(
      ctx,
      { type: "edit_product", productId: id },
      "✏️ <b>EDIT PRODUCT</b>\n\nKirim:\n<code>harga | nama | deskripsi</code>",
    );
  });

  bot.callbackQuery(/^panel:stock:add:([a-f\d]{24})$/i, adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery();
    const id = ctx.match[1];
    if (!id) return;
    await ask(ctx, { type: "add_stock", productId: id }, "📥 Kirim stok, satu item per baris. Maksimal 100 item.");
  });

  bot.callbackQuery(/^panel:stock:remove:([a-f\d]{24})$/i, adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery();
    const id = ctx.match[1];
    if (!id) return;
    await ask(ctx, { type: "remove_stock", productId: id }, "📤 Kirim jumlah stok yang mau dihapus.");
  });

  bot.callbackQuery(/^panel:stock:clear:([a-f\d]{24})$/i, adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery({ text: "Stok akan dikosongkan." });
    const id = ctx.match[1];
    if (!id) return;
    const product = await ProductModel.findById(id).select("name isActive stock").lean();
    if (!product) return void await ctx.reply("Produk tidak ditemukan.");
    await ProductModel.updateOne({ _id: id }, { $set: { stock: [] } });
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PRODUCT_STOCK_CLEAR",
      resource: "product",
      resourceId: id,
      metadata: { removedCount: product.stock.length },
    });
    await renderProduct(ctx, id);
  });

  bot.callbackQuery(/^panel:stock:view:([a-f\d]{24})$/i, adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery();
    const id = ctx.match[1];
    if (!id) return;
    const product = await ProductModel.findById(id).select("name isActive stock").lean();
    if (!product) return void ctx.reply("Produk tidak ditemukan.");
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PRODUCT_STOCK_VIEW",
      resource: "product",
      resourceId: id,
      metadata: { count: product.stock.length },
    });
    await ctx.reply(
      "📦 <b>" + escapeHtml(product.name) + "</b>\nStok tersedia: <b>" + product.stock.length + "</b>\n\nIsi stok tidak ditampilkan.",
      { parse_mode: "HTML", reply_markup: productActions(id, product.isActive) },
    );
  });

  bot.callbackQuery(/^panel:status:(on|off):([a-f\d]{24})$/i, adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery();
    const active = ctx.match[1] === "on";
    const id = ctx.match[2];
    if (!id) return;
    const product = await ProductModel.findByIdAndUpdate(
      id,
      { $set: { isActive: active } },
      { new: true },
    ).select("name isActive");
    if (!product) return void ctx.reply("Produk tidak ditemukan.");
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PRODUCT_STATUS_CHANGE",
      resource: "product",
      resourceId: id,
      metadata: { isActive: active },
    });
    await renderProduct(ctx, id);
  });

  bot.callbackQuery(/^panel:(delete|restore):([a-f\d]{24})$/i, adminOnly, async (ctx: AdminContext) => {
    await ctx.answerCallbackQuery();
    const action = ctx.match[1];
    const id = ctx.match[2];
    if (!id) return;
    const active = action === "restore";
    const product = await ProductModel.findByIdAndUpdate(
      id,
      { $set: { isActive: active } },
      { new: true },
    ).select("name isActive");
    if (!product) return void ctx.reply("Produk tidak ditemukan.");
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: active ? "PRODUCT_ENABLE" : "PRODUCT_DISABLE",
      resource: "product",
      resourceId: id,
    });
    await renderProduct(ctx, id);
  });

  bot.on("message:text", adminOnly, async (ctx: AdminContext) => {
    if (!ctx.from || ctx.message.text.startsWith("/")) return;
    if (!ctx.session.adminAction) return;
    await handleAction(ctx, ctx.message.text);
  });
}
