import { InlineKeyboard, type Bot, type Context } from "grammy";
import { AuditLogModel, OrderModel, ProductModel, UserModel } from "../../database/models/index.js";
import { adminOnly, writeAdminAudit } from "./auth.js";
import { parseProductInput, parseStockInput } from "./input.js";

function adminMenu(): InlineKeyboard {
  return new InlineKeyboard()
    .text("📦 Produk", "admin:products")
    .text("➕ Tambah", "admin:addproduct")
    .row()
    .text("📊 Transaksi", "admin:transactions")
    .text("👥 User", "admin:users")
    .row()
    .text("📋 Audit", "admin:audit")
    .text("🔄 Refresh", "admin:dashboard");
}

function formatProductRow(product: {
  _id: unknown;
  name: string;
  price: number;
  isActive: boolean;
  stock: string[];
}): string {
  return (
    (product.isActive ? "🟢 " : "🔴 ") +
    "<code>" + String(product._id) + "</code> | " +
    product.name +
    " | Rp" + product.price.toLocaleString("id-ID") +
    " | stok " + product.stock.length
  );
}

async function sendProducts(ctx: Context): Promise<void> {
  const products = await ProductModel.find()
    .select("name price isActive stock")
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();

  const body = products.length
    ? [
        "📦 <b>PRODUCT MANAGEMENT</b>",
        "━━━━━━━━━━━━━━━━━━━━",
        "",
        ...products.map(formatProductRow),
        "",
        "Gunakan /product &lt;id&gt; untuk detail.",
      ].join("\n")
    : "📦 <b>PRODUCT MANAGEMENT</b>\n\nBelum ada produk.";

  await ctx.reply(body, { parse_mode: "HTML", reply_markup: adminMenu() });
}

async function productId(ctx: Context): Promise<string | null> {
  const id = ctx.match.trim();
  if (!/^[a-f\d]{24}$/i.test(id)) {
    await ctx.reply("Format: <code>/COMMAND &lt;ID produk&gt;</code>", { parse_mode: "HTML" });
    return null;
  }
  return id;
}

export function registerAdminCommands(bot: Bot<Context>): void {
  bot.command("admin", adminOnly, async (ctx) => {
    if (!ctx.from) return;

    const [orders, users, products, paid, failed, pending] = await Promise.all([
      OrderModel.countDocuments(),
      UserModel.countDocuments(),
      ProductModel.countDocuments(),
      OrderModel.countDocuments({ status: "PAID" }),
      OrderModel.countDocuments({ status: "FAILED" }),
      OrderModel.countDocuments({ status: "PENDING_PAYMENT" }),
    ]);

    await writeAdminAudit({
      actorId: String(ctx.from.id),
      action: "ADMIN_DASHBOARD_VIEW",
      resource: "admin",
      resourceId: String(ctx.from.id),
    });

    await ctx.reply(
      [
        "🛠️ <b>ADMIN DASHBOARD</b>",
        "━━━━━━━━━━━━━━━━━━━━",
        "👥 Users: <b>" + users + "</b>",
        "📦 Products: <b>" + products + "</b>",
        "🧾 Orders: <b>" + orders + "</b>",
        "⏳ Pending: <b>" + pending + "</b>",
        "✅ Paid: <b>" + paid + "</b>",
        "❌ Failed: <b>" + failed + "</b>",
        "",
        "Gunakan tombol atau /adminhelp.",
      ].join("\n"),
      { parse_mode: "HTML", reply_markup: adminMenu() },
    );
  });

  bot.command("adminhelp", adminOnly, async (ctx) => {
    await ctx.reply(
      [
        "🛡️ <b>ADMIN COMMANDS</b>",
        "━━━━━━━━━━━━━━━━━━━━",
        "",
        "<b>Dashboard</b>",
        "/admin — dashboard",
        "/adminhelp — daftar command",
        "",
        "<b>Product Management</b>",
        "/products — semua produk",
        "/product ID — detail produk",
        "/addproduct harga | nama | deskripsi",
        "/editproduct ID | harga | nama | deskripsi",
        "/deleteproduct ID — nonaktifkan",
        "/restoreproduct ID — aktifkan",
        "/setproduct ID on|off — status",
        "/addstock ID — item stok per baris",
        "/clearstock ID — kosongkan stok",
        "/removestock ID jumlah — hapus N stok terakhir",
        "/stock ID — cek jumlah stok",
        "/searchproduct kata — cari produk",
        "",
        "<b>Operations</b>",
        "/transactions [orderId]",
        "/users — user terbaru",
        "/audit — audit log",
      ].join("\n"),
      { parse_mode: "HTML" },
    );
  });

  bot.command("products", adminOnly, async (ctx) => {
    if (ctx.from) {
      await writeAdminAudit({
        actorId: String(ctx.from.id),
        action: "PRODUCT_LIST",
        resource: "product",
        resourceId: "catalog",
      });
    }
    await sendProducts(ctx);
  });

  bot.command("product", adminOnly, async (ctx) => {
    if (!ctx.from) return;
    const id = await productId(ctx);
    if (!id) return;

    const product = await ProductModel.findById(id)
      .select("name description price isActive provider providerProductId stock createdAt updatedAt")
      .lean();

    if (!product) {
      await ctx.reply("Produk tidak ditemukan.");
      return;
    }

    await writeAdminAudit({
      actorId: String(ctx.from.id),
      action: "PRODUCT_VIEW",
      resource: "product",
      resourceId: id,
    });

    await ctx.reply(
      [
        "📦 <b>PRODUCT DETAIL</b>",
        "━━━━━━━━━━━━━━━━━━━━",
        "ID: <code>" + String(product._id) + "</code>",
        "Nama: <b>" + product.name + "</b>",
        "Harga: Rp" + product.price.toLocaleString("id-ID"),
        "Status: " + (product.isActive ? "🟢 Aktif" : "🔴 Nonaktif"),
        "Provider: " + product.provider,
        "Provider ID: " + (product.providerProductId ?? "—"),
        "Stok: <b>" + product.stock.length + "</b>",
        "Dibuat: " + product.createdAt.toISOString(),
        "Diubah: " + product.updatedAt.toISOString(),
        "",
        product.description || "Tanpa deskripsi.",
      ].join("\n"),
      { parse_mode: "HTML" },
    );
  });

  bot.command("addproduct", adminOnly, async (ctx) => {
    if (!ctx.from) return;
    const input = parseProductInput(ctx.match);

    if (!input) {
      await ctx.reply("Format: <code>/addproduct harga | nama | deskripsi</code>", { parse_mode: "HTML" });
      return;
    }

    const product = await ProductModel.create(input);

    await writeAdminAudit({
      actorId: String(ctx.from.id),
      action: "PRODUCT_CREATE",
      resource: "product",
      resourceId: String(product._id),
      metadata: { name: product.name, price: product.price },
    });

    await ctx.reply(
      "✅ Produk dibuat.\n\nID: <code>" +
        String(product._id) +
        "</code>\nNama: " +
        product.name +
        "\nHarga: Rp" +
        product.price.toLocaleString("id-ID") +
        "\nStatus: 🟢 Aktif",
      { parse_mode: "HTML" },
    );
  });

  bot.command("editproduct", adminOnly, async (ctx) => {
    if (!ctx.from) return;

    const parts = ctx.match.split("|");
    const id = parts.shift()?.trim() ?? "";
    const rawPrice = parts.shift()?.trim() ?? "";
    const name = parts.shift()?.trim() ?? "";
    const description = parts.join("|").trim();
    const price = Number(rawPrice);

    if (
      !/^[a-f\d]{24}$/i.test(id) ||
      !Number.isSafeInteger(price) ||
      price < 1 ||
      !name ||
      name.length > 100 ||
      description.length > 500
    ) {
      await ctx.reply("Format: <code>/editproduct ID | harga | nama | deskripsi</code>", { parse_mode: "HTML" });
      return;
    }

    const product = await ProductModel.findByIdAndUpdate(
      id,
      { $set: { price, name, description } },
      { new: true, runValidators: true },
    ).select("name price description isActive stock");

    if (!product) {
      await ctx.reply("Produk tidak ditemukan.");
      return;
    }

    await writeAdminAudit({
      actorId: String(ctx.from.id),
      action: "PRODUCT_UPDATE",
      resource: "product",
      resourceId: id,
      metadata: { name, price },
    });

    await ctx.reply("✅ Produk diperbarui.\n\n" + formatProductRow(product), { parse_mode: "HTML" });
  });

  bot.command("deleteproduct", adminOnly, async (ctx) => {
    if (!ctx.from) return;
    const id = await productId(ctx);
    if (!id) return;

    const product = await ProductModel.findByIdAndUpdate(
      id,
      { $set: { isActive: false } },
      { new: true },
    ).select("name isActive stock");

    if (!product) {
      await ctx.reply("Produk tidak ditemukan.");
      return;
    }

    await writeAdminAudit({
      actorId: String(ctx.from.id),
      action: "PRODUCT_DISABLE",
      resource: "product",
      resourceId: id,
      metadata: { stockRemaining: product.stock.length },
    });

    await ctx.reply(
      "🗑️ Produk <b>" + product.name + "</b> dinonaktifkan. Stok tidak dihapus.",
      { parse_mode: "HTML" },
    );
  });

  bot.command("restoreproduct", adminOnly, async (ctx) => {
    if (!ctx.from) return;
    const id = await productId(ctx);
    if (!id) return;

    const product = await ProductModel.findByIdAndUpdate(
      id,
      { $set: { isActive: true } },
      { new: true },
    ).select("name isActive");

    if (!product) {
      await ctx.reply("Produk tidak ditemukan.");
      return;
    }

    await writeAdminAudit({
      actorId: String(ctx.from.id),
      action: "PRODUCT_ENABLE",
      resource: "product",
      resourceId: id,
    });

    await ctx.reply("♻️ Produk <b>" + product.name + "</b> diaktifkan kembali.", { parse_mode: "HTML" });
  });

  bot.command("setproduct", adminOnly, async (ctx) => {
    if (!ctx.from) return;
    const [id, state, ...extra] = ctx.match.trim().split(/\s+/);

    if (
      !id ||
      !state ||
      extra.length > 0 ||
      !/^[a-f\d]{24}$/i.test(id) ||
      !["on", "off"].includes(state)
    ) {
      await ctx.reply("Format: <code>/setproduct ID on|off</code>", { parse_mode: "HTML" });
      return;
    }

    const product = await ProductModel.findByIdAndUpdate(
      id,
      { $set: { isActive: state === "on" } },
      { new: true },
    ).select("name isActive");

    if (!product) {
      await ctx.reply("Produk tidak ditemukan.");
      return;
    }

    await writeAdminAudit({
      actorId: String(ctx.from.id),
      action: "PRODUCT_STATUS_CHANGE",
      resource: "product",
      resourceId: id,
      metadata: { isActive: product.isActive },
    });

    await ctx.reply(
      (product.isActive ? "🟢 " : "🔴 ") +
        product.name +
        ": " +
        (product.isActive ? "aktif" : "nonaktif") +
        ".",
    );
  });

  bot.command("addstock", adminOnly, async (ctx) => {
    if (!ctx.from) return;
    const input = parseStockInput(ctx.match);

    if (!input) {
      await ctx.reply(
        "Format: <code>/addstock ID produk</code> lalu satu item stok per baris (maksimal 100).",
        { parse_mode: "HTML" },
      );
      return;
    }

    const product = await ProductModel.findByIdAndUpdate(
      input.productId,
      { $push: { stock: { $each: input.items } } },
      { new: true, runValidators: true },
    ).select("name stock");

    if (!product) {
      await ctx.reply("Produk tidak ditemukan.");
      return;
    }

    await writeAdminAudit({
      actorId: String(ctx.from.id),
      action: "PRODUCT_STOCK_ADD",
      resource: "product",
      resourceId: input.productId,
      metadata: { count: input.items.length },
    });

    await ctx.reply(
      "✅ " +
        input.items.length +
        " item ditambahkan ke <b>" +
        product.name +
        "</b>. Stok sekarang: <b>" +
        product.stock.length +
        "</b>.",
      { parse_mode: "HTML" },
    );
  });

  bot.command("stock", adminOnly, async (ctx) => {
    if (!ctx.from) return;
    const id = await productId(ctx);
    if (!id) return;

    const product = await ProductModel.findById(id).select("name stock").lean();
    if (!product) {
      await ctx.reply("Produk tidak ditemukan.");
      return;
    }

    await writeAdminAudit({
      actorId: String(ctx.from.id),
      action: "PRODUCT_STOCK_VIEW",
      resource: "product",
      resourceId: id,
      metadata: { count: product.stock.length },
    });

    await ctx.reply(
      "📦 <b>" +
        product.name +
        "</b>\nStok tersedia: <b>" +
        product.stock.length +
        "</b>\n\nIsi stok sengaja tidak ditampilkan.",
      { parse_mode: "HTML" },
    );
  });

  bot.command("clearstock", adminOnly, async (ctx) => {
    if (!ctx.from) return;
    const id = await productId(ctx);
    if (!id) return;

    const product = await ProductModel.findById(id).select("name stock").lean();
    if (!product) {
      await ctx.reply("Produk tidak ditemukan.");
      return;
    }

    await ProductModel.updateOne({ _id: id }, { $set: { stock: [] } });

    await writeAdminAudit({
      actorId: String(ctx.from.id),
      action: "PRODUCT_STOCK_CLEAR",
      resource: "product",
      resourceId: id,
      metadata: { removedCount: product.stock.length },
    });

    await ctx.reply(
      "🧹 Stok <b>" +
        product.name +
        "</b> dikosongkan. Item dihapus: " +
        product.stock.length +
        ".",
      { parse_mode: "HTML" },
    );
  });

  bot.command("removestock", adminOnly, async (ctx) => {
    if (!ctx.from) return;
    const [id, rawCount, ...extra] = ctx.match.trim().split(/\s+/);
    const count = Number(rawCount);

    if (
      !id ||
      extra.length > 0 ||
      !/^[a-f\d]{24}$/i.test(id) ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > 1000
    ) {
      await ctx.reply("Format: <code>/removestock ID jumlah</code>", { parse_mode: "HTML" });
      return;
    }

    const product = await ProductModel.findById(id).select("name stock").lean();
    if (!product) {
      await ctx.reply("Produk tidak ditemukan.");
      return;
    }

    if (product.stock.length < count) {
      await ctx.reply("Stok tidak cukup. Tersedia: " + product.stock.length + ".");
      return;
    }

    await ProductModel.updateOne(
      { _id: id },
      { $set: { stock: product.stock.slice(0, product.stock.length - count) } },
    );

    await writeAdminAudit({
      actorId: String(ctx.from.id),
      action: "PRODUCT_STOCK_REMOVE",
      resource: "product",
      resourceId: id,
      metadata: { count },
    });

    await ctx.reply(
      "🧹 " +
        count +
        " item stok terakhir dihapus dari <b>" +
        product.name +
        "</b>. Sisa: <b>" +
        (product.stock.length - count) +
        "</b>.",
      { parse_mode: "HTML" },
    );
  });

  bot.command("searchproduct", adminOnly, async (ctx) => {
    if (!ctx.from) return;
    const query = ctx.match.trim();

    if (!query || query.length > 100) {
      await ctx.reply("Format: <code>/searchproduct kata kunci</code>", { parse_mode: "HTML" });
      return;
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
      actorId: String(ctx.from.id),
      action: "PRODUCT_SEARCH",
      resource: "product",
      resourceId: "search",
      metadata: { query },
    });

    await ctx.reply(
      products.length
        ? ["🔎 <b>HASIL PENCARIAN</b>", "", ...products.map(formatProductRow)].join("\n")
        : "Produk tidak ditemukan.",
      { parse_mode: "HTML" },
    );
  });

  bot.command("transactions", adminOnly, async (ctx) => {
    if (!ctx.from) return;
    const id = ctx.match.trim();

    if (id && !/^(ORD-[A-F0-9]{8}|[a-f\d]{24})$/i.test(id)) {
      await ctx.reply("Order ID tidak valid.");
      return;
    }

    const orders = await OrderModel.find(
      id ? { $or: [{ orderNumber: id }, { _id: id }] } : {},
    )
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();

    await writeAdminAudit({
      actorId: String(ctx.from.id),
      action: "TRANSACTIONS_VIEW",
      resource: "order",
      resourceId: id || "recent",
      metadata: { count: orders.length },
    });

    await ctx.reply(
      orders
        .map((order) => "#" + order.orderNumber + " · " + order.status + " · Rp" + order.total.toLocaleString("id-ID"))
        .join("\n") || "Tidak ada transaksi.",
    );
  });

  bot.command("users", adminOnly, async (ctx) => {
    if (!ctx.from) return;
    const [total, recent] = await Promise.all([
      UserModel.countDocuments(),
      UserModel.find()
        .select("telegramId username firstName lastName balance createdAt")
        .sort({ createdAt: -1 })
        .limit(20)
        .lean(),
    ]);

    await writeAdminAudit({
      actorId: String(ctx.from.id),
      action: "USERS_VIEW",
      resource: "user",
      resourceId: "recent",
      metadata: { total },
    });

    const lines = recent.map(
      (user) =>
        "<code>" +
        user.telegramId +
        "</code> · " +
        (user.username ? "@" + user.username : user.firstName) +
        " · Rp" +
        user.balance.toLocaleString("id-ID"),
    );

    await ctx.reply(
      ["👥 <b>USERS</b>", "Total: <b>" + total + "</b>", "", ...lines].join("\n"),
      { parse_mode: "HTML" },
    );
  });

  bot.command("audit", adminOnly, async (ctx) => {
    if (!ctx.from) return;
    const logs = await AuditLogModel.find().sort({ createdAt: -1 }).limit(30).lean();

    await ctx.reply(
      logs.length
        ? [
            "📋 <b>AUDIT LOG</b>",
            "",
            ...logs.map(
              (log) =>
                (log.createdAt?.toISOString() ?? "—") +
                " · <code>" +
                log.actorId +
                "</code> · " +
                log.action +
                " · " +
                log.resource +
                "/" +
                log.resourceId,
            ),
          ].join("\n")
        : "Audit log kosong.",
      { parse_mode: "HTML" },
    );
  });

  bot.callbackQuery("admin:dashboard", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.reply("Gunakan /admin untuk memuat dashboard terbaru.");
  });

  bot.callbackQuery("admin:products", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await sendProducts(ctx);
  });

  bot.callbackQuery("admin:transactions", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.reply("Gunakan /transactions untuk melihat transaksi terbaru.");
  });

  bot.callbackQuery("admin:users", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.reply("Gunakan /users untuk melihat user terbaru.");
  });

  bot.callbackQuery("admin:audit", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.reply("Gunakan /audit untuk melihat audit log terbaru.");
  });

  bot.callbackQuery("admin:addproduct", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.reply("Gunakan:\n<code>/addproduct harga | nama | deskripsi</code>", { parse_mode: "HTML" });
  });
}
