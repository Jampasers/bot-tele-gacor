import { Bot, InlineKeyboard, type Context, type SessionFlavor } from "grammy";
import { AuditLogModel, OrderModel, ProductModel, UserModel, PromoCodeModel, DigitalStockModel } from "../../database/models/index.js";
import { adminOnly, writeAdminAudit } from "./auth.js";
import { parseProductInput, parseStockInput } from "./input.js";
import { handleVpsAdminAction, registerVpsAdminPanel } from "../vps/admin-actions.js";
import { addStock, addBulkDiscount, addOrUpdateBulkDiscount, deleteBulkDiscount, clearBulkDiscounts, clearStock, removeStock, resolveWarrantyClaim, getProductWithStock, getUnsoldStockPaginated, getSingleStockItem, takeStockItem, deleteStockItem, takeStockBulk, getAllProducts, getPlatformStats, getRestockSubscribers, clearRestockSubscribers } from "../products/service.js";
import { WarrantyClaimModel } from "../../database/models/index.js";

export type AdminPanelAction =
  | { type: "add_product" }
  | { type: "edit_product"; productId: string; field?: "price" | "description" | "deliveryMessage" | "warranty" | "maxClaims" }
  | { type: "add_stock"; productId: string }
  | { type: "remove_stock"; productId: string }
  | { type: "bulk_add"; productId: string }
  | { type: "bulk_delete"; productId: string }
  | { type: "delivery_message"; productId: string }
  | { type: "warranty"; productId: string }
  | { type: "max_claims"; productId: string }
  | { type: "search_claim" }
  | { type: "search_product" }
  | { type: "search_order" }
  | { type: "add_promo" }
  | { type: "vps_add" }
  | { type: "vps_edit"; imageId: string }
  | { type: "vps_url"; imageId: string; firmware: "bios" | "uefi" }
  | { type: "vps_price"; imageId: string }
  | { type: "vps_req"; imageId: string }
  | { type: "vps_postinstall"; imageId: string }
  | { type: "vps_advanced"; imageId: string };

export type VpsUserAction =
  | "choose_ip"
  | "choose_port"
  | "choose_username"
  | "choose_password";

export interface AdminSession {
  userAction?:
    | { type: "warranty_claim"; orderId: string; productId: string }
    | { type: "product_quantity"; productId: string; category?: string }
    | { type: "product_promo"; productId: string; quantity: number };
  adminAction?: AdminPanelAction;
  vpsAction?: VpsUserAction;
  vpsImageId?: string;
  vpsHost?: string;
  vpsPort?: number;
  vpsUsername?: string;
  vpsPassword?: string;
  vpsOrderId?: string;
}

export type AdminContext = Context & SessionFlavor<AdminSession>;

const objectIdPattern = /^[a-f\d]{24}$/i;
const PRODUCT_PAGE_SIZE = 8;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function compact(value: string, max: number): string {
  return value.replace(/[\r\n\t]+/g, " ").trim().slice(0, max);
}

function mainKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("📦 Products", "panel:products:1")
    .text("➕ Add Product", "panel:add")
    .row()
    .text("🧾 Transactions", "panel:transactions:1")
    .text("👥 Users", "panel:users:1")
    .row()
    .text("📋 Audit Log", "panel:audit:1")
    .text("🔎 Search Product", "panel:search")
    .text("🎟️ Promo", "panel:promo")
    .row()
    .text("🖥️ VPS Installer", "vpsadmin:list")
    .row()
    .text("🔄 Refresh", "panel:home")
    .row()
    .text("🏠 Menu Utama", "main-menu");
}

function backKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("⬅️ Panel", "panel:home")
    .text("📦 Products", "panel:products:1");
}

function productActions(productId: string, active: boolean, fulfillmentType: "STOCK" | "CUSTOM"): InlineKeyboard {
  const keyboard = new InlineKeyboard()
    .text("✏️ Edit", "panel:edit:" + productId)
    .text("🏷️ Bulk", "panel:bulk:" + productId)
    .row()
    .text("💬 Delivery", "panel:delivery:" + productId)
    .text("🛡️ Warranty", "panel:warranty:" + productId)
    .row();

  if (fulfillmentType === "STOCK") {
    keyboard
      .text("📥 Add Stock", "panel:stock:add:" + productId)
      .row()
      .text("📤 Remove Stock", "panel:stock:remove:" + productId)
      .text("📊 Stock", "panel:stock:view:" + productId)
      .row()
      .text("🧹 Clear Stock", "panel:confirm:clear:" + productId);
  }

  keyboard
    .text("🗑️ Delete", "panel:confirm:delete:" + productId).row()
    .text(active ? "🔴 Disable" : "🟢 Enable", active ? "panel:confirm:disable:" + productId : "panel:status:on:" + productId)
    .row()
    .text("⬅️ Products", "panel:products:1")
    .text("🏠 Panel", "panel:home");
  return keyboard;
}

async function renderPromos(ctx: AdminContext): Promise<void> {
  const promos = await PromoCodeModel.find({}).sort({createdAt:-1}).limit(20).lean();
  const text = ["🎟️ <b>PROMO / VOUCHER</b>","━━━━━━━━━━━━━━━━━━━━","",...promos.map(p=>`<code>${escapeHtml(p.code)}</code> · ${p.discountType==="PERCENTAGE"?p.discountValue+"%":"Rp"+p.discountValue.toLocaleString("id-ID")} · ${p.usedCount}/${p.quota} · ${p.isActive?"🟢":"🔴"}`), "", promos.length?"":"<i>Belum ada promo.</i>"].join("\n");
  await ctx.reply(text,{parse_mode:"HTML",reply_markup:new InlineKeyboard().text("➕ Buat Promo","panel:promo:add").row().text("⬅️ Panel","panel:home")});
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
    "Pilih menu di bawah. CRUD produk dilakukan dari panel.",
  ].join("\n");

  if (edit && ctx.callbackQuery?.message) {
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: mainKeyboard() });
  } else {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: mainKeyboard() });
  }
}

async function renderProducts(ctx: AdminContext, page = 1, edit = false): Promise<void> {
  const total = await ProductModel.countDocuments();
  const pages = Math.max(1, Math.ceil(total / PRODUCT_PAGE_SIZE));
  const safePage = Math.min(Math.max(page, 1), pages);
  const products = await ProductModel.find()
    .select("name category price isActive stock fulfillmentType")
    .sort({ createdAt: -1 })
    .skip((safePage - 1) * PRODUCT_PAGE_SIZE)
    .limit(PRODUCT_PAGE_SIZE)
    .lean();

  const header = [
    "📦 <b>PRODUCT MANAGEMENT</b>",
    "<code>NO  PRODUCT                 PRICE       STK STATUS</code>",
    "<code>────────────────────────────────────────────────</code>",
  ];

  const stockCounts = await Promise.all(products.map(async (product) => product.fulfillmentType === "CUSTOM" ? Number.MAX_SAFE_INTEGER : DigitalStockModel.countDocuments({ productId: product._id, status: "AVAILABLE" })));
  const table = products.length
    ? products.map((product, index) => {
        const no = String((safePage - 1) * PRODUCT_PAGE_SIZE + index + 1).padStart(2, " ");
        const name = compact(product.name, 21).padEnd(21, " ");
        const price = ("Rp" + product.price.toLocaleString("id-ID")).padStart(10, " ");
        const stock = (product.fulfillmentType === "CUSTOM" ? "ORD" : String(stockCounts[index])).padStart(3, " ");
        const status = product.isActive ? "ON " : "OFF";
        return no + "  " + name + "  " + price + "  " + stock + "  " + status;
      }).join("\n")
    : "Belum ada produk.";

  const keyboard = new InlineKeyboard();
  for (const product of products) {
    const number = products.indexOf(product) + 1;
    keyboard.text(
      number + ". " + compact(product.name, 24),
      "panel:product:" + String(product._id),
    ).row();
  }

  if (safePage > 1) keyboard.text("‹ Prev", "panel:products:" + (safePage - 1));
  keyboard.text("· " + safePage + "/" + pages + " ·", "panel:products:" + safePage);
  if (safePage < pages) keyboard.text("Next ›", "panel:products:" + (safePage + 1));
  keyboard.row()
    .text("➕ Add", "panel:add")
    .text("🔎 Search", "panel:search")
    .row()
    .text("⬅️ Panel", "panel:home");

  const text = [
    ...header,
    "<pre>" + escapeHtml(table) + "</pre>",
    "",
    "Total: <b>" + total + "</b> · Page <b>" + safePage + "/" + pages + "</b>",
  ].join("\n");

  if (edit && ctx.callbackQuery?.message) {
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: keyboard });
  } else {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
  }
}

async function renderProduct(ctx: AdminContext, id: string, edit = false): Promise<void> {
  if (!objectIdPattern.test(id)) {
    await ctx.reply("ID produk tidak valid.");
    return;
  }

  const product = await ProductModel.findById(id)
    .select("name description price isActive provider providerProductId fulfillmentType deliveryType deliveryMessage fileId fileUrl webhookUrl apiHeader warrantyDuration warrantyUnit maxClaims bulkDiscounts stock category createdAt updatedAt")
    .lean();

  if (!product) {
    await ctx.reply("Produk tidak ditemukan.");
    return;
  }

  const liveStock = product.fulfillmentType === "CUSTOM"
    ? Number.MAX_SAFE_INTEGER
    : await DigitalStockModel.countDocuments({ productId: product._id, status: "AVAILABLE" });

  const text = [
    "📦 <b>PRODUCT DETAIL</b>",
    "━━━━━━━━━━━━━━━━━━━━",
    "",
    "🆔 <code>" + product._id + "</code>",
    "🏷️ <b>" + escapeHtml(product.name) + "</b>",
    "📁 Kategori: " + escapeHtml(product.category || "Umum"),
    "💰 Rp" + product.price.toLocaleString("id-ID"),
    "📊 Status: " + (product.isActive ? "🟢 Aktif" : "🔴 Nonaktif"),
    "📦 Stok: <b>" + (product.fulfillmentType === "CUSTOM" ? "Create by Order" : product.stock.length) + "</b>",
    "🚚 Delivery: <b>" + escapeHtml(product.deliveryType || "CREDENTIAL") + "</b>",
    "🔌 Provider: " + escapeHtml(product.provider),
    "🔗 Provider ID: " + escapeHtml(product.providerProductId ?? "—"),
    "🎁 Bulk Discount: <b>" + (product.bulkDiscounts?.length ?? 0) + " tier</b>",
    "🛡️ Warranty: <b>" + (product.warrantyDuration ? product.warrantyDuration + " " + product.warrantyUnit : "Tidak ada") + "</b>",
    "📨 Max Claims: <b>" + String(product.maxClaims ?? 1) + "</b>",
    "📄 File ID: " + escapeHtml(product.fileId ?? "—"),
    "🔗 File URL: " + escapeHtml(product.fileUrl ?? "—"),
    "🌐 Webhook: " + escapeHtml(product.webhookUrl ?? "—"),
    "",
    escapeHtml(product.description || "Tanpa deskripsi."),
    product.deliveryMessage ? "\n📨 Delivery Message:\n" + escapeHtml(product.deliveryMessage) : "",
    "",
    "Dibuat: " + product.createdAt.toISOString(),
    "Diubah: " + product.updatedAt.toISOString(),
  ].join("\n");

  const keyboard = productActions(id, product.isActive, product.fulfillmentType);
  if (edit && ctx.callbackQuery?.message) {
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: keyboard });
  } else {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
  }
}

async function renderTransactions(ctx: AdminContext, page = 1, edit = false): Promise<void> {
  const pageSize = 10;
  const total = await OrderModel.countDocuments();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(page, 1), pages);
  const orders = await OrderModel.find()
    .select("orderNumber status total userId createdAt")
    .sort({ createdAt: -1 })
    .skip((safePage - 1) * pageSize)
    .limit(pageSize)
    .lean();

  const text = [
    "🧾 <b>TRANSACTIONS</b>",
    "<code>ORDER          STATUS             TOTAL</code>",
    "<code>────────────────────────────────────────</code>",
    "<code>" + (orders.length
      ? orders.map((order) =>
          compact(order.orderNumber, 14).padEnd(14, " ") + "  " +
          compact(order.status, 18).padEnd(18, " ") + "  Rp" +
          order.total.toLocaleString("id-ID"),
        ).join("\n")
      : "Belum ada transaksi.") + "</code>",
    "",
    "Total: <b>" + total + "</b> · Page <b>" + safePage + "/" + pages + "</b>",
  ].join("\n");

  const keyboard = new InlineKeyboard().text("🔎 Cari Order", "panel:searchorder").row();
  if (safePage > 1) keyboard.text("‹ Prev", "panel:transactions:" + (safePage - 1));
  keyboard.text("· " + safePage + "/" + pages + " ·", "panel:transactions:" + safePage);
  if (safePage < pages) keyboard.text("Next ›", "panel:transactions:" + (safePage + 1));
  keyboard.row().text("⬅️ Panel", "panel:home");

  if (edit && ctx.callbackQuery?.message) {
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: keyboard });
  } else {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
  }
}

async function renderUsers(ctx: AdminContext, page = 1, edit = false): Promise<void> {
  const pageSize = 10;
  const total = await UserModel.countDocuments();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(page, 1), pages);
  const users = await UserModel.find()
    .select("telegramId username firstName balance")
    .sort({ createdAt: -1 })
    .skip((safePage - 1) * pageSize)
    .limit(pageSize)
    .lean();

  const text = [
    "👥 <b>USERS</b>",
    "<code>TELEGRAM ID       USER                 BALANCE</code>",
    "<code>──────────────────────────────────────────────</code>",
    "<code>" + (users.length
      ? users.map((user) =>
          compact(user.telegramId, 17).padEnd(17, " ") + "  " +
          compact(user.username ? "@" + user.username : user.firstName, 20).padEnd(20, " ") + "  Rp" +
          user.balance.toLocaleString("id-ID"),
        ).join("\n")
      : "Belum ada user.") + "</code>",
    "",
    "Total: <b>" + total + "</b> · Page <b>" + safePage + "/" + pages + "</b>",
  ].join("\n");

  const keyboard = new InlineKeyboard();
  if (safePage > 1) keyboard.text("‹ Prev", "panel:users:" + (safePage - 1));
  keyboard.text("· " + safePage + "/" + pages + " ·", "panel:users:" + safePage);
  if (safePage < pages) keyboard.text("Next ›", "panel:users:" + (safePage + 1));
  keyboard.row().text("⬅️ Panel", "panel:home");

  if (edit && ctx.callbackQuery?.message) {
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: keyboard });
  } else {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
  }
}

async function renderAudit(ctx: AdminContext, page = 1, edit = false): Promise<void> {
  const pageSize = 10;
  const total = await AuditLogModel.countDocuments();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(page, 1), pages);
  const logs = await AuditLogModel.find()
    .sort({ createdAt: -1 })
    .skip((safePage - 1) * pageSize)
    .limit(pageSize)
    .lean();

  const text = [
    "📋 <b>AUDIT LOG</b>",
    "",
    ...(logs.length
      ? logs.map((log) =>
          (log.createdAt?.toISOString() ?? "—") + " · <code>" +
          escapeHtml(log.actorId) + "</code> · " +
          escapeHtml(log.action) + " · " +
          escapeHtml(log.resource) + "/" + escapeHtml(log.resourceId),
        )
      : ["Audit log kosong."]),
    "",
    "Total: <b>" + total + "</b> · Page <b>" + safePage + "/" + pages + "</b>",
  ].join("\n");

  const keyboard = new InlineKeyboard();
  if (safePage > 1) keyboard.text("‹ Prev", "panel:audit:" + (safePage - 1));
  keyboard.text("· " + safePage + "/" + pages + " ·", "panel:audit:" + safePage);
  if (safePage < pages) keyboard.text("Next ›", "panel:audit:" + (safePage + 1));
  keyboard.row().text("⬅️ Panel", "panel:home");

  if (edit && ctx.callbackQuery?.message) {
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: keyboard });
  } else {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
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

  if (action.type === "add_promo") {
    const parts=input.split("|").map(v=>v.trim());
    if(parts.length<6){await ctx.reply("Format: <code>KODE | FIXED/PERCENTAGE | NILAI | MIN SPEND | QUOTA | EXPIRES ISO</code>",{parse_mode:"HTML"});return true;}
    const [code,type,value,minSpend,quota,expires]=parts;
    if(type!=="FIXED"&&type!=="PERCENTAGE") {await ctx.reply("Tipe harus FIXED atau PERCENTAGE.");return true;}
    const expiresAt=new Date(expires!); const discountValue=Number(value), min=Number(minSpend), q=Number(quota);
    if(!code||!Number.isFinite(discountValue)||!Number.isFinite(min)||!Number.isInteger(q)||q<1||Number.isNaN(expiresAt.getTime())){await ctx.reply("Data promo tidak valid.");return true;}
    await PromoCodeModel.create({code:code!.toUpperCase(),discountType:type,discountValue,minSpend:min,quota:q,expiresAt,isActive:true});
    ctx.session.adminAction=undefined;
    await ctx.reply("✅ Promo berhasil dibuat.",{reply_markup:new InlineKeyboard().text("🎟️ Lihat Promo","panel:promo").text("⬅️ Panel","panel:home")});
    return true;
  }
  if (action.type === "add_product") {
    const parsed = parseProductInput(input);
    if (!parsed) {
      await ctx.reply("Format salah.\n\n<code>harga | nama | kategori | deskripsi</code>", { parse_mode: "HTML" });
      return true;
    }

    const product = await ProductModel.create(parsed);
    ctx.session.adminAction = undefined;
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PRODUCT_CREATE",
      resource: "product",
      resourceId: String(product._id),
      metadata: { price: product.price, name: product.name },
    });
    await ctx.reply("✅ Produk berhasil dibuat.", {
      reply_markup: productActions(String(product._id), true, product.fulfillmentType),
    });
    return true;
  }

  if (action.type === "edit_product") {
    const product = await ProductModel.findById(action.productId).select("name price description deliveryMessage warrantyDuration warrantyUnit maxClaims isActive fulfillmentType").lean();
    if (!product) {
      ctx.session.adminAction = undefined;
      await ctx.reply("Produk tidak ditemukan.");
      return true;
    }

    const field = action.field;
    if (!field) {
      await ctx.reply("Pilih field produk yang mau diubah.", {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard()
          .text("💰 Harga", "panel:edit:" + action.productId + ":price")
          .text("📝 Deskripsi", "panel:edit:" + action.productId + ":description")
          .row()
          .text("💬 Delivery Message", "panel:edit:" + action.productId + ":deliveryMessage")
          .row()
          .text("🛡️ Garansi", "panel:edit:" + action.productId + ":warranty")
          .text("🔢 Max Klaim", "panel:edit:" + action.productId + ":maxClaims")
          .row()
          .text("⬅️ Product", "panel:product:" + action.productId),
      });
      return true;
    }

    let update: Record<string, unknown>;
    let label: string;
    if (field === "price") {
      const value = Number(input.trim());
      if (!Number.isSafeInteger(value) || value < 0) {
        await ctx.reply("Harga tidak valid. Kirim angka, misalnya <code>15000</code>.", { parse_mode: "HTML" });
        return true;
      }
      update = { price: value };
      label = "harga";
    } else if (field === "description") {
      update = { description: input.trim() === "-" ? "" : input.trim() };
      label = "deskripsi";
    } else if (field === "deliveryMessage") {
      update = { deliveryMessage: input.trim() === "-" ? "" : input.trim() };
      label = "delivery message";
    } else if (field === "warranty") {
      const match = input.trim().toLowerCase().match(/^(\\d+)\\s*(jam|hari|minggu|bulan|h|d|w|m)?$/);
      if (!match) {
        await ctx.reply("Format garansi tidak valid. Contoh: <code>24 jam</code>, <code>7 hari</code>, <code>2 minggu</code>, <code>1 bulan</code>, atau <code>0</code>.", { parse_mode: "HTML" });
        return true;
      }
      const duration = Number(match[1]);
      const unit = match[2] ?? "hari";
      if (duration === 0) update = { warrantyDuration: 0, warrantyUnit: "NONE" };
      else {
        const warrantyUnit = unit === "jam" || unit === "h" ? "HOURS" : unit === "minggu" || unit === "w" ? "WEEKS" : unit === "bulan" || unit === "m" ? "MONTHS" : "DAYS";
        update = { warrantyDuration: duration, warrantyUnit };
      }
      label = "garansi";
    } else {
      const value = Number(input.trim());
      if (!Number.isSafeInteger(value) || value < 0) {
        await ctx.reply("Max klaim tidak valid. Kirim angka, misalnya <code>1</code>.", { parse_mode: "HTML" });
        return true;
      }
      update = { maxClaims: value };
      label = "max klaim";
    }

    const updated = await ProductModel.findByIdAndUpdate(action.productId, { $set: update }, { new: true, runValidators: true })
      .select("name isActive fulfillmentType");
    if (!updated) {
      ctx.session.adminAction = undefined;
      await ctx.reply("Produk tidak ditemukan.");
      return true;
    }

    ctx.session.adminAction = undefined;
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PRODUCT_UPDATE",
      resource: "product",
      resourceId: action.productId,
      metadata: { field: label },
    });
    await ctx.reply("✅ " + label + " produk diperbarui.", {
      reply_markup: productActions(action.productId, updated.isActive, updated.fulfillmentType),
    });
    return true;
  }

  if (action.type === "add_stock") {
    const parsed = parseStockInput(action.productId + "\n" + input);
    if (!parsed) {
      await ctx.reply("Stok tidak valid. Satu item per baris, maksimal 100 item.");
      return true;
    }

    const product = await ProductModel.findById(action.productId).select("name stock isActive fulfillmentType").lean();
    if (!product) {
      ctx.session.adminAction = undefined;
      await ctx.reply("Produk tidak ditemukan.");
      return true;
    }
    await addStock(action.productId, parsed.items);
    const subscribers = await getRestockSubscribers(action.productId);
    for (const subscriber of subscribers) {
      await ctx.api.sendMessage(Number(subscriber.chatId), `🔔 <b>Restock!</b> Produk <b>${escapeHtml(product.name)}</b> sekarang tersedia lagi.\n\nSilakan cek katalog untuk membeli.`, { parse_mode:"HTML", reply_markup:new InlineKeyboard().text("🛍️ Beli Sekarang","catalog") }).catch(() => undefined);
    }
    if (subscribers.length) await clearRestockSubscribers(action.productId);

    ctx.session.adminAction = undefined;
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PRODUCT_STOCK_ADD",
      resource: "product",
      resourceId: action.productId,
      metadata: { count: parsed.items.length },
    });
    const liveStock = product.fulfillmentType === "CUSTOM"
      ? Number.MAX_SAFE_INTEGER
      : await DigitalStockModel.countDocuments({ productId: action.productId, status: "AVAILABLE" });
    await ctx.reply("✅ " + parsed.items.length + " item stok ditambahkan. Stok sekarang: " + (product.fulfillmentType === "CUSTOM" ? "Create by Order" : liveStock) + ".", {
      reply_markup: productActions(action.productId, product.isActive, product.fulfillmentType),
    });
    return true;
  }

  if (action.type === "remove_stock") {
    const count = Number(input.trim());
    if (!Number.isSafeInteger(count) || count < 1 || count > 1000) {
      await ctx.reply("Kirim jumlah stok yang valid, misalnya <code>5</code>.", { parse_mode: "HTML" });
      return true;
    }

    const product = await ProductModel.findById(action.productId).select("name stock isActive fulfillmentType").lean();
    if (!product) {
      ctx.session.adminAction = undefined;
      await ctx.reply("Produk tidak ditemukan.");
      return true;
    }
    if (product.fulfillmentType === "CUSTOM") {
      await ctx.reply("Produk Create by Order tidak memiliki stok.");
      return true;
    }
    const available = await getUnsoldStockPaginated(action.productId, 0, 1);
    if (available.total < count) {
      await ctx.reply("Stok tidak cukup. Tersedia: " + available.total + ".");
      return true;
    }
    const removed = await takeStockBulk(action.productId, count);
    const values = removed.values;
    ctx.session.adminAction = undefined;
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PRODUCT_STOCK_REMOVE",
      resource: "product",
      resourceId: action.productId,
      metadata: { count, values: values.join("\n") },
    });
    await ctx.reply("🧹 " + count + " item stok diambil/dihapus.", {
      reply_markup: productActions(action.productId, product.isActive, product.fulfillmentType),
    });
    return true;
  }

  if (action.type === "bulk_add") {
    const parts = input.trim().split(/\s+/).map(Number);
    if (parts.length !== 2 || !Number.isSafeInteger(parts[0]) || !Number.isSafeInteger(parts[1]) || parts[0] < 2 || parts[1] < 0) {
      await ctx.reply("Format: <code>5 14000</code>", { parse_mode: "HTML" });
      return true;
    }
    await addOrUpdateBulkDiscount(action.productId, parts[0], parts[1]);
    ctx.session.adminAction = undefined;
    await ctx.reply("✅ Tier bulk ditambahkan.", { reply_markup: productActions(action.productId, true, "STOCK") });
    return true;
  }

  if (action.type === "bulk_delete") {
    const minQty = Number(input.trim());
    if (!Number.isSafeInteger(minQty) || minQty < 2) { await ctx.reply("Kirim minimum quantity."); return true; }
    await deleteBulkDiscount(action.productId, minQty);
    ctx.session.adminAction = undefined;
    await ctx.reply("🗑️ Tier bulk dihapus.");
    return true;
  }

  if (action.type === "delivery_message") {
    const value = input.trim() === "-" ? "" : input.trim();
    if (value.length > 2000) { await ctx.reply("Pesan terlalu panjang."); return true; }
    await ProductModel.updateOne({ _id: action.productId }, { $set: { deliveryMessage: value } });
    ctx.session.adminAction = undefined;
    await ctx.reply("✅ Delivery message diperbarui.");
    return true;
  }

  if (action.type === "warranty") {
    const match = input.trim().match(/^(\d+)\s*(h|d|w|m|hours?|days?|weeks?|months?|NONE)?$/i);
    if (!match) { await ctx.reply("Format: <code>24 jam</code>, <code>7 hari</code>, <code>2 minggu</code>, <code>1 bulan</code>, atau <code>0</code>.", { parse_mode: "HTML" }); return true; }
    const duration = Number(match[1]);
    const unitRaw = (match[2] || "NONE").toLowerCase();
    const unit = unitRaw.startsWith("h") ? "HOURS" : unitRaw.startsWith("d") ? "DAYS" : unitRaw.startsWith("w") ? "WEEKS" : unitRaw.startsWith("m") ? "MONTHS" : "NONE";
    await ProductModel.updateOne({ _id: action.productId }, { $set: { warrantyDuration: duration, warrantyUnit: duration ? unit : "NONE" } });
    ctx.session.adminAction = undefined;
    await ctx.reply("✅ Garansi diperbarui.");
    return true;
  }

  if (action.type === "max_claims") {
    const value = Number(input.trim());
    if (!Number.isSafeInteger(value) || value < 0 || value > 100) { await ctx.reply("Jumlah klaim tidak valid."); return true; }
    await ProductModel.updateOne({ _id: action.productId }, { $set: { maxClaims: value } });
    ctx.session.adminAction = undefined;
    await ctx.reply("✅ Max claims diperbarui.");
    return true;
  }

  if (action.type === "search_claim") {
    const claim = await WarrantyClaimModel.findOne({ _id: input.trim() }).lean();
    if (!claim) { ctx.session.adminAction = undefined; await ctx.reply("Claim tidak ditemukan."); return true; }
    ctx.session.adminAction = undefined;
    await ctx.reply([
      "🛡️ <b>WARRANTY CLAIM</b>", "",
      "ID: <code>" + claim._id + "</code>",
      "Status: <b>" + claim.status + "</b>",
      "Order: <code>" + claim.orderId + "</code>",
      "Product: <code>" + claim.productId + "</code>",
      "Reason: " + escapeHtml(claim.reason),
    ].join("\n"), { parse_mode: "HTML", reply_markup: new InlineKeyboard()
      .text("♻️ Replace", "panel:claim:replace:" + claim._id)
      .text("💸 Refund", "panel:claim:refund:" + claim._id)
      .row().text("❌ Reject", "panel:claim:reject:" + claim._id) });
    return true;
  }

  if (action.type === "search_product") {
    const query = input.trim();
    if (!query || query.length > 100) {
      await ctx.reply("Keyword tidak valid.");
      return true;
    }

    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(escaped, "i");
    const products = await ProductModel.find({
      $or: [{ name: regex }, { description: regex }, { providerProductId: regex }],
    }).select("name price isActive stock").limit(30).lean();

    ctx.session.adminAction = undefined;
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
        (product.isActive ? "🟢 " : "🔴 ") + compact(product.name, 35),
        "panel:product:" + String(product._id),
      ).row();
    }
    keyboard.text("⬅️ Products", "panel:products:1");

    const searchText = products.length
      ? "🔎 <b>HASIL PENCARIAN</b>\n\n<pre>" +
        products
          .map((product) => {
            return (
              compact(product.name, 30).padEnd(30, " ") + "  Rp" +
              product.price.toLocaleString("id-ID").padStart(10, " ") + "  " +
              String(product.stock.length).padStart(3, " ") + "  " +
              (product.isActive ? "ON" : "OFF")
            );
          })
          .join("\n") +
        "</pre>"
      : "Produk tidak ditemukan.";

    await ctx.reply(searchText, {
      parse_mode: "HTML",
      reply_markup: keyboard,
    });
    return true;
  }

  if (action.type === "search_order") {
    const query = input.trim();
    const order = await OrderModel.findOne({
      $or: [{ orderNumber: query }, ...(objectIdPattern.test(query) ? [{ _id: query }] : [])],
    }).lean();

    ctx.session.adminAction = undefined;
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
            "Order: <code>" + escapeHtml(order.orderNumber) + "</code>",
            "Status: <b>" + escapeHtml(order.status) + "</b>",
            "Total: Rp" + order.total.toLocaleString("id-ID"),
            "User ID: <code>" + escapeHtml(String(order.userId)) + "</code>",
            "Dibuat: " + order.createdAt.toISOString(),
          ].join("\n")
        : "Order tidak ditemukan.",
      { parse_mode: "HTML", reply_markup: backKeyboard() },
    );
    return true;
  }

  if (await handleVpsAdminAction(ctx, input)) return true;
  return false;
}

export async function openAdminPanel(ctx: AdminContext): Promise<void> {
  await renderHome(ctx);
}

export function registerAdminPanel(bot: Bot<AdminContext>): void {
  bot.command("panel", adminOnly, async (ctx) => {
    await renderHome(ctx);
  });

  bot.callbackQuery("panel:home", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = undefined;
    await renderHome(ctx, true);
  });

  bot.callbackQuery("panel:promo", adminOnly, async (ctx) => { await ctx.answerCallbackQuery(); await renderPromos(ctx); });
bot.callbackQuery("panel:promo:add", adminOnly, async (ctx) => { await ctx.answerCallbackQuery(); await ask(ctx,{type:"add_promo"},"🎟️ Format: <code>KODE | FIXED/PERCENTAGE | NILAI | MIN SPEND | QUOTA | EXPIRES ISO</code>"); });
bot.callbackQuery(/^panel:products:(\d+)$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderProducts(ctx, Number(ctx.match[1]), true);
  });

  bot.callbackQuery(/^panel:transactions:(\d+)$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderTransactions(ctx, Number(ctx.match[1]), true);
  });

  bot.callbackQuery(/^panel:users:(\d+)$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderUsers(ctx, Number(ctx.match[1]), true);
  });

  bot.callbackQuery(/^panel:audit:(\d+)$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderAudit(ctx, Number(ctx.match[1]), true);
  });

  bot.callbackQuery(/^panel:bulk:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const id = ctx.match[1];
    const product = await ProductModel.findById(id).select("name price bulkDiscounts").lean();
    if (!product) return void await ctx.reply("Produk tidak ditemukan.");
    const tiers = product.bulkDiscounts ?? [];
    const kb = new InlineKeyboard();
    for (const tier of tiers) kb.text("🗑️ ≥" + tier.minQty + " · Rp" + tier.pricePerUnit.toLocaleString("id-ID"), "panel:bulk:delete:" + id + ":" + tier.minQty).row();
    kb.text("➕ Tambah / Ubah Tier", "panel:bulk:add:" + id).row().text("🧹 Hapus Semua", "panel:bulk:clear:" + id).row().text("⬅️ Product", "panel:product:" + id);
    await ctx.reply("🏷️ <b>BULK PRICING</b>\n\n" + (tiers.length ? tiers.map(t => "≥" + t.minQty + " → Rp" + t.pricePerUnit.toLocaleString("id-ID") + "/item").join("\n") : "<i>Belum ada tier.</i>"), { parse_mode: "HTML", reply_markup: kb });
  });
  bot.callbackQuery(/^panel:bulk:add:([a-f\d]{24})$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery(); await ask(ctx,{type:"bulk_add",productId:ctx.match[1]},"🏷️ Format: <code>minQty hargaPerUnit</code>"); });
  bot.callbackQuery(/^panel:bulk:delete:([a-f\d]{24}):(\d+)$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery(); await deleteBulkDiscount(ctx.match[1], Number(ctx.match[2])); await ctx.reply("✅ Tier bulk dihapus.",{reply_markup:new InlineKeyboard().text("🏷️ Bulk","panel:bulk:"+ctx.match[1]).text("⬅️ Product","panel:product:"+ctx.match[1])}); });
  bot.callbackQuery(/^panel:bulk:clear:([a-f\d]{24})$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery(); await clearBulkDiscounts(ctx.match[1]); await ctx.reply("🧹 Semua tier bulk dihapus.",{reply_markup:new InlineKeyboard().text("🏷️ Bulk","panel:bulk:"+ctx.match[1]).text("⬅️ Product","panel:product:"+ctx.match[1])}); });

  bot.callbackQuery(/^panel:delivery:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "delivery_message", productId: ctx.match[1] }, "💬 Kirim delivery message baru. Kirim <code>-</code> untuk kosongkan.");
  });
  bot.callbackQuery(/^panel:warranty:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "warranty", productId: ctx.match[1] }, "🛡️ Format: <code>24 jam</code> / <code>7 hari</code> / <code>2 minggu</code> / <code>1 bulan</code> / <code>0</code>");
  });
  bot.callbackQuery(/^panel:maxclaims:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "max_claims", productId: ctx.match[1] }, "🎟️ Kirim jumlah maksimum klaim.");
  });
  bot.callbackQuery(/^panel:claim:(replace|refund|reject):([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const claimId = ctx.match[2];
    const action = ctx.match[1] as "replace" | "refund" | "reject";
    try {
      await resolveWarrantyClaim(claimId, action, String(ctx.from?.id ?? "unknown"));
      await ctx.reply("✅ Claim diproses: " + action);
    } catch (error) {
      await ctx.reply("❌ Gagal memproses claim: " + (error instanceof Error ? error.message : "unknown"));
    }
  });

  bot.callbackQuery("panel:add", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "add_product" }, [
      "➕ <b>ADD PRODUCT</b>",
      "",
      "Kirim format lengkap:",
      "<code>harga | nama | kategori | deskripsi | tipe | provider | delivery | deliveryMessage | fileId | fileUrl | webhookUrl | apiHeaderJSON | warrantyDuration | warrantyUnit | maxClaims | bulkDiscounts</code>",
      "",
      "Tipe: STOCK / CUSTOM",
      "Delivery: CREDENTIAL / FILE / DYNAMIC_API / MANUAL_PREORDER",
      "Bulk: <code>5:14000;10:13000</code>",
      "Contoh GPT:",
      "<code>15000 | ChatGPT Free Plan Verify Codex | Umum | Create by order | CUSTOM | gpt | DYNAMIC_API</code>",
    ].join("\n"));
  });

  bot.callbackQuery("panel:search", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "search_product" }, "🔎 Kirim nama/keyword produk.");
  });

  bot.callbackQuery("panel:searchorder", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "search_order" }, "🔎 Kirim Order ID atau MongoDB ObjectId.");
  });

  bot.callbackQuery("panel:cancel", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Dibatalkan." });
    ctx.session.adminAction = undefined;
    await renderHome(ctx);
  });

  bot.callbackQuery(/^panel:product:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderProduct(ctx, ctx.match[1], true);
  });

  bot.callbackQuery(/^panel:edit:([a-f\d]{24})(?::(price|description|deliveryMessage|warranty|maxClaims))?$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const productId = ctx.match[1]!;
    const field = ctx.match[2] as "price" | "description" | "deliveryMessage" | "warranty" | "maxClaims" | undefined;
    if (!field) {
      await handleAction(ctx, "");
      ctx.session.adminAction = { type: "edit_product", productId };
      await ctx.reply("✏️ <b>EDIT PRODUCT</b>\n\nPilih bagian yang mau diubah:", {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard()
          .text("💰 Harga", "panel:edit:" + productId + ":price")
          .text("📝 Deskripsi", "panel:edit:" + productId + ":description")
          .row()
          .text("💬 Delivery Message", "panel:edit:" + productId + ":deliveryMessage")
          .row()
          .text("🛡️ Garansi", "panel:edit:" + productId + ":warranty")
          .text("🔢 Max Klaim", "panel:edit:" + productId + ":maxClaims")
          .row()
          .text("⬅️ Product", "panel:product:" + productId),
      });
      return;
    }
    const prompts: Record<string,string> = {
      price: "💰 Kirim harga baru, contoh: <code>15000</code>",
      description: "📝 Kirim deskripsi baru. Kirim <code>-</code> untuk kosongkan.",
      deliveryMessage: "💬 Kirim delivery message baru. Kirim <code>-</code> untuk kosongkan.",
      warranty: "🛡️ Kirim garansi: <code>24 jam</code> / <code>7 hari</code> / <code>2 minggu</code> / <code>1 bulan</code> / <code>0</code>",
      maxClaims: "🔢 Kirim jumlah maksimal klaim, contoh: <code>1</code>",
    };
    await ask(ctx, { type: "edit_product", productId, field }, prompts[field]);
  });

  bot.callbackQuery(/^panel:stock:add:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "add_stock", productId: ctx.match[1] }, "📥 Kirim stok, satu item per baris. Maksimal 100 item.");
  });

  bot.callbackQuery(/^panel:stock:remove:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "remove_stock", productId: ctx.match[1] }, "📤 Kirim jumlah stok yang mau dihapus.");
  });

  bot.callbackQuery(/^panel:stock:view:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const id = ctx.match[1];
    const product = await getProductWithStock(id);
    if (!product) return void await ctx.reply("Produk tidak ditemukan.");
    if (product.fulfillmentType === "CUSTOM") {
      return void await ctx.reply(
        "📦 <b>" + escapeHtml(product.name) + "</b>\n\nCreate by Order aktif. Produk ini tidak memakai stok; item dibuat saat order diproses.",
        { parse_mode: "HTML", reply_markup: productActions(id, product.isActive, product.fulfillmentType) },
      );
    }
    const data = await getUnsoldStockPaginated(id, 0, 5);
    const keyboard = new InlineKeyboard();
    for (const item of data.items) {
      const preview = item.value.length > 28 ? item.value.slice(0, 25) + "..." : item.value;
      keyboard.text("📤 " + preview, "panel:stock:take:" + String(item._id) + ":0").row();
    }
    keyboard
      .text("⚡ Ambil N", "panel:stock:takebulk:" + id + ":0")
      .text("🧹 Clear", "panel:stock:clear:" + id)
      .row()
      .text("⬅️ Product", "panel:product:" + id);
    if (data.totalPages > 1) keyboard.row().text("Next ›", "panel:stock:page:" + id + ":1");
    await ctx.reply(
      "📦 <b>" + escapeHtml(product.name) + "</b>\nStok tersedia: <b>" + data.total + "</b>\n\nKlik item untuk mengambil stok FIFO.",
      { parse_mode: "HTML", reply_markup: keyboard },
    );
  });

  bot.callbackQuery(/^panel:stock:take:([a-f\d]{24}):\d+$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const item = await takeStockItem(ctx.match[1]);
    await ctx.reply(item ? "✅ Stok diambil:\n<code>" + escapeHtml(item.value) + "</code>" : "❌ Stok sudah tidak tersedia.", { parse_mode: "HTML" });
  });
  bot.callbackQuery(/^panel:stock:takebulk:([a-f\d]{24}):(\d+)$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "remove_stock", productId: ctx.match[1] }, "⚡ Kirim jumlah stok yang ingin diambil/dikeluarkan.");
  });
  bot.callbackQuery(/^panel:stock:clear:([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.reply("⚠️ <b>Kosongkan semua stok?</b>", { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("✅ Ya", "panel:confirmyes:clear:" + ctx.match[1]).text("❌ Batal", "panel:product:" + ctx.match[1]) });
  });
  bot.callbackQuery(/^panel:stock:page:([a-f\d]{24}):(\d+)$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const id = ctx.match[1];
    const page = Number(ctx.match[2]);
    const product = await getProductWithStock(id);
    if (!product) return void await ctx.reply("Produk tidak ditemukan.");
    const data = await getUnsoldStockPaginated(id, page, 5);
    const keyboard = new InlineKeyboard();
    for (const item of data.items) keyboard.text("📤 " + (item.value.length > 28 ? item.value.slice(0,25) + "..." : item.value), "panel:stock:take:" + String(item._id) + ":0").row();
    if (data.page > 0) keyboard.text("‹ Prev", "panel:stock:page:" + id + ":" + (data.page - 1));
    if (data.page < data.totalPages - 1) keyboard.text("Next ›", "panel:stock:page:" + id + ":" + (data.page + 1));
    keyboard.row().text("⬅️ Product", "panel:product:" + id);
    await ctx.reply("📦 <b>" + escapeHtml(product.name) + "</b>\nStok tersedia: <b>" + data.total + "</b>", { parse_mode: "HTML", reply_markup: keyboard });
  });

  bot.callbackQuery(/^panel:status:(on|off):([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const active = ctx.match[1] === "on";
    const id = ctx.match[2];
    const product = await ProductModel.findByIdAndUpdate(id, { $set: { isActive: active } }, { new: true }).select("name isActive");
    if (!product) return void await ctx.reply("Produk tidak ditemukan.");
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: "PRODUCT_STATUS_CHANGE",
      resource: "product",
      resourceId: id,
      metadata: { isActive: active },
    });
    await renderProduct(ctx, id);
  });

  bot.callbackQuery(/^panel:confirm:(clear|disable|restore|delete):([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const action = ctx.match[1];
    const id = ctx.match[2];
    const product = await ProductModel.findById(id).select("name isActive stock").lean();
    if (!product) return void await ctx.reply("Produk tidak ditemukan.");

    const isClear = action === "clear";
    const isDisable = action === "disable";
    const isDelete = action === "delete";
    const title = isClear ? "KOSONGKAN STOK" : isDisable ? "NONAKTIFKAN PRODUK" : isDelete ? "HAPUS PRODUK" : "RESTORE PRODUK";
    const warning = isClear
      ? "Semua " + product.stock.length + " item stok akan dihapus."
      : isDelete
        ? "Produk, stok digital, dan claim terkait akan dihapus permanen."
      : isDisable
        ? "Produk tidak akan tampil/terjual sebagai produk aktif. Stok tetap aman."
        : "Produk akan diaktifkan kembali.";

    const keyboard = new InlineKeyboard()
      .text("✅ Ya, lanjut", "panel:confirmyes:" + action + ":" + id)
      .text("❌ Batal", "panel:product:" + id);

    await ctx.reply("⚠️ <b>" + title + "</b>\n\n" + escapeHtml(warning) + "\n\nLanjut?", {
      parse_mode: "HTML",
      reply_markup: keyboard,
    });
  });

  bot.callbackQuery(/^panel:confirmyes:(clear|disable|restore|delete):([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Diproses..." });
    const action = ctx.match[1];
    const id = ctx.match[2];
    const product = await ProductModel.findById(id).select("name isActive stock").lean();
    if (!product) return void await ctx.reply("Produk tidak ditemukan.");

    if (action === "clear") {
      await clearStock(id);
      await writeAdminAudit({
        actorId: String(ctx.from?.id ?? "unknown"),
        action: "PRODUCT_STOCK_CLEAR",
        resource: "product",
        resourceId: id,
        metadata: { removedCount: product.stock.length },
      });
    } else if (action === "delete") {
      await ProductModel.deleteOne({ _id: id });
      const { DigitalStockModel, CartModel } = await import("../../database/models/index.js");
      await DigitalStockModel.deleteMany({ productId: id });
      await CartModel.updateMany({}, { $pull: { items: { productId: id } } });
      await WarrantyClaimModel.deleteMany({ productId: id });
      await writeAdminAudit({ actorId: String(ctx.from?.id ?? "unknown"), action: "PRODUCT_DELETE", resource: "product", resourceId: id });
      return void await renderProducts(ctx, 1);
    } else {
      const active = action === "restore";
      await ProductModel.updateOne({ _id: id }, { $set: { isActive: active } });
      await writeAdminAudit({
        actorId: String(ctx.from?.id ?? "unknown"),
        action: active ? "PRODUCT_ENABLE" : "PRODUCT_DISABLE",
        resource: "product",
        resourceId: id,
      });
    }

    await renderProduct(ctx, id);
  });

  registerVpsAdminPanel(bot);

  bot.on("message:text", adminOnly, async (ctx) => {
    if (!ctx.from || ctx.message.text.startsWith("/")) return;
    if (!ctx.session.adminAction) return;
    await handleAction(ctx, ctx.message.text);
  });
}