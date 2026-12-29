import { Bot, InlineKeyboard, type Context, type SessionFlavor } from "grammy";
import { AuditLogModel, OrderModel, ProductModel, UserModel, PromoCodeModel, DigitalStockModel, BotConfigModel } from "../../database/models/index.js";
import { adminOnly, writeAdminAudit } from "./auth.js";
import { parseProductInput, parseStockInput } from "./input.js";
import { handleVpsAdminAction, registerVpsAdminPanel } from "../../plugins/vpsadmin/index.js";
import { handlePaymentAdminAction, registerPaymentAdminPanel, type PaymentAdminAction } from "../../plugins/payadmin/index.js";
import type { DynamicGoBizGateway } from "../payments/settings.js";
import type { CloudSelection } from "../../plugins/cloud/index.js";
import type { CloudAdminAction } from "../../plugins/cloudadmin/index.js";
import type { VpsUserAction } from "../../plugins/vps/contracts.js";
import { addStock, addBulkDiscount, addOrUpdateBulkDiscount, deleteBulkDiscount, clearBulkDiscounts, clearStock, removeStock, resolveWarrantyClaim, getProductWithStock, getUnsoldStockPaginated, getSingleStockItem, takeStockItem, deleteStockItem, takeStockBulk, getAllProducts, getPlatformStats, getRestockSubscribers, clearRestockSubscribers } from "../products/service.js";
import { WarrantyClaimModel } from "../../database/models/index.js";
import { sendVpsInstallTestimonialPreview } from "../../services/testimonial-channel.js";
import {
  broadcastToRecipients,
  getRegisteredUserTelegramIds,
  isBroadcastRunning,
  runExclusiveBroadcast,
  type BroadcastPayload,
} from "../../services/broadcast.js";

export type AdminPanelAction =
  | { type: "add_product" }
  | { type: "edit_product"; productId: string; field?: "price" | "category" | "description" | "deliveryMessage" | "warranty" | "maxClaims" }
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
  | { type: "adjust_balance"; telegramId: string; mode: "inc" | "dec" }
  | { type: "broadcast_compose" }
  | { type: "broadcast_confirm"; payload: BroadcastPayload; targetCount: number }
  | { type: "force_sub_add" }
  | { type: "force_sub_remove"; targetId: string }
  | { type: "force_sub_toggle" }
  | { type: "testimonial_set" }
  | { type: "testimonial_link_set" }
  | { type: "testimonial_toggle" }
  | { type: "audit_channel_set" }
  | { type: "audit_channel_toggle" }
  | { type: "vps_add" }
  | { type: "vps_edit"; imageId: string }
  | { type: "vps_url"; imageId: string; firmware: "bios" | "uefi" }
  | { type: "vps_price"; imageId: string }
  | { type: "vps_req"; imageId: string }
  | { type: "vps_postinstall"; imageId: string }
  | { type: "vps_advanced"; imageId: string }
  | { type: "vps_global_price" }
  | { type: "vps_global_wallpaper" }
  | { type: "vps_free_add" }
  | { type: "vps_free_revoke" }
  | CloudAdminAction
  | PaymentAdminAction;

export interface AdminSession {
  userAction?:
    | { type: "warranty_claim"; orderId: string; productId: string }
    | { type: "product_quantity"; productId: string; category?: string }
    | { type: "product_promo"; productId: string; quantity: number }
    | { type: "topup_amount" };
  adminAction?: AdminPanelAction;
  cloud?: CloudSelection;
  vpsAction?: VpsUserAction;
  vpsImageId?: string;
  vpsHost?: string;
  vpsPort?: number;
  vpsUsername?: string;
  vpsAuthMethod?: "password" | "key";
  vpsPassword?: string;
  vpsPrivateKey?: string;
  vpsPassphrase?: string;
  vpsInstallChrome?: boolean;
  vpsOrderId?: string;
  vpsProvisionMode?: "manual" | "digitalocean";
  vpsDoOsFamily?: "windows" | "linux";
  vpsDoAccountId?: string;
  vpsDoRegion?: string;
  vpsDoRegionName?: string;
  vpsDoImageSlug?: string;
  vpsDoImageName?: string;
  vpsDoSize?: string;
  vpsDoSizeLabel?: string;
  vpsDoRegionsCache?: Array<{ slug: string; name: string }>;
  vpsDoImagesCache?: Array<{ slug: string; name: string; distribution: string; minDiskSize: number }>;
  vpsDoSizesCache?: Array<{ slug: string; label: string; memory: number; vcpus: number; disk: number; priceMonthly: number }>;
  vpsDoRetryOrderId?: string;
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
    .text("⚙️ Bot Settings", "panel:settings")
    .row()
    .text("🔎 Search Product", "panel:search")
    .text("🎟️ Promo", "panel:promo")
    .row()
    .text("🖥️ VPS Installer", "vpsadmin:list")
    .text("💳 Payment / QRIS", "payadmin:settings")
    .row()
    .text("☁️ Cloud VPS (DO/Linode)", "cvadm:home")
    .text("📢 Broadcast", "panel:broadcast")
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
  return new InlineKeyboard()
    .text("📥 ➕ Tambah Stok", "dga_stk_add_" + productId)
    .text("📦 📋 Kelola & Ambil Stok", "dga_stk_view_" + productId + "_0")
    .row()
    .text("✏️ 💰 Ubah Harga", "dga_price_" + productId)
    .text("📂 Ubah Kategori", "dga_category_" + productId)
    .row()
    .text("🏷️ Atur Diskon Grosir", "dga_bulk_" + productId + "_0")
    .row()
    .text("✏️ 📝 Ubah Deskripsi", "dga_desc_" + productId)
    .text("✏️ 💬 Pesan Pengiriman", "dga_delivmsg_" + productId)
    .row()
    .text("🛡️ Ubah Garansi", "dga_warr_" + productId + "_0")
    .text("🔢 Ubah Max Klaim", "dga_mclm_" + productId + "_0")
    .row()
    .text(active ? "🔴 Nonaktifkan" : "🟢 Aktifkan", "dga_tgl_" + productId + "_0")
    .text("🧹 Kosongkan Stok", "dga_stk_clr_" + productId)
    .row()
    .text("🗑️ Hapus Produk", "dga_del_" + productId + "_0")
    .row()
    .text("🔙 Kembali ke Daftar Produk", "dga_list_0");
}

async function renderBotSettings(ctx: AdminContext, edit = false): Promise<void> {
  const config = await BotConfigModel.findOne().lean() ?? {
    forceSubEnabled: false, forceSubTargets: [], testimonialEnabled: false, testimonialChannel: "",
    testimonialLink: "", auditLogEnabled: false, auditLogChannel: "", auditLogLink: "",
  };

  const targets = config.forceSubTargets?.length
    ? config.forceSubTargets.map((t, i) =>
        `<b>${i + 1}. ${escapeHtml(t.name)}</b> — ${t.type === "group" ? "👥 Group" : "📢 Channel"}
   <code>${escapeHtml(t.chatId)}</code> · ${t.enabled ? "🟢 ON" : "🔴 OFF"}`
      ).join("\n")
    : "<i>Belum ada grup/channel.</i>";

  const text =
    "⚙️ <b>BOT SETTINGS</b>\n━━━━━━━━━━━━━━━━━━━━\n\n" +
    "🔒 <b>Must Join:</b> " + (config.forceSubEnabled ? "🟢 ON" : "🔴 OFF") + "\n" +
    targets + "\n\n" +
    "⭐ <b>Testimoni Channel:</b> " + (config.testimonialEnabled ? "🟢 ON" : "🔴 OFF") + "\n" +
    (config.testimonialChannel ? "<code>" + escapeHtml(config.testimonialChannel) + "</code>" : "<i>Belum diatur.</i>") + "\n" +
    "🔗 <b>Link Channel:</b> " + (config.testimonialLink ? "<code>" + escapeHtml(config.testimonialLink) + "</code>" : "<i>Belum diatur.</i>") + "\n" +
    "<i>Auto-post pembelian digital setelah terkirim dan jasa install VPS setelah READY.</i>\n\n" +
    "🛡️ <b>Audit Log Channel:</b> " + (config.auditLogEnabled ? "🟢 ON" : "🔴 OFF") + "\n" +
    (config.auditLogChannel ? "<code>" + escapeHtml(config.auditLogChannel) + "</code>" : "<i>Belum diatur.</i>");

  const kb = new InlineKeyboard()
    .text(config.forceSubEnabled ? "🔴 Matikan Must Join" : "🟢 Aktifkan Must Join", "settings:force:toggle")
    .row()
    .text("➕ Tambah Group/Channel", "settings:force:add");

  for (const target of config.forceSubTargets ?? []) {
    kb.row().text("🗑️ Hapus " + compact(target.name, 25), "settings:force:remove:" + target._id);
  }

  kb.row()
    .text(config.testimonialEnabled ? "🔴 Matikan Testimoni" : "🟢 Aktifkan Testimoni", "settings:testimonial:toggle")
    .text("✏️ Set Testimoni", "settings:testimonial:set")
    .text("🔗 Set Link", "settings:testimonial:link")
    .row()
    .text("🧪 Test Kirim Testimoni", "settings:testimonial:test")
    .row()
    .text(config.auditLogEnabled ? "🔴 Matikan Audit" : "🟢 Aktifkan Audit", "settings:audit:toggle")
    .text("✏️ Set Audit Channel", "settings:audit:set")
    .row()
    .text("⬅️ Panel", "panel:home");

  if (edit && ctx.callbackQuery?.message) {
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
  } else {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
  }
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
  if (!objectIdPattern.test(id)) return void await ctx.reply("ID produk tidak valid.");
  const product = await ProductModel.findById(id).select("name category description price isActive provider providerProductId fulfillmentType deliveryType deliveryMessage warrantyDuration warrantyUnit maxClaims bulkDiscounts createdAt updatedAt").lean();
  if (!product) return void await ctx.reply("Produk tidak ditemukan.");
  const stock = product.fulfillmentType === "CUSTOM" ? Number.MAX_SAFE_INTEGER : await DigitalStockModel.countDocuments({ productId: product._id, status: "AVAILABLE" });
  const sold = await DigitalStockModel.countDocuments({ productId: product._id, status: "SOLD" });
  const warranty = product.warrantyDuration > 0 && product.warrantyUnit !== "NONE" ? product.warrantyDuration + " " + product.warrantyUnit.toLowerCase() : "Tanpa Garansi";
  const bulk = product.bulkDiscounts?.length ? "\n" + product.bulkDiscounts.map(t => "  • Beli ≥ " + t.minQty + " item ➔ <b>Rp" + t.pricePerUnit.toLocaleString("id-ID") + "</b>/item").join("\n") + "\n" : " <i>(Belum disetel)</i>\n";
  const desc = product.description ? "\n📝 <b>Deskripsi:</b>\n" + escapeHtml(product.description) + "\n" : "";
  const delivery = product.deliveryMessage ? "\n💬 <b>Pesan Pengiriman:</b>\n<i>" + escapeHtml(product.deliveryMessage) + "</i>\n" : "\n💬 <b>Pesan Pengiriman:</b> <i>(Belum disetel)</i>\n";
  const text = "📦 <b>Detail Produk: " + escapeHtml(product.name) + "</b>\n" +
    "──────────────────────────────\n\n" +
    "🆔 <b>ID Produk:</b> <code>" + product._id + "</code>\n" +
    "📂 <b>Kategori:</b> " + escapeHtml(product.category || "Umum") + "\n" +
    "💰 <b>Harga Normal:</b> <b>Rp" + product.price.toLocaleString("id-ID") + "</b>\n" +
    "🏷️ <b>Diskon Grosir:</b>" + bulk +
    "🛡️ <b>Garansi:</b> <b>" + warranty + "</b>\n" +
    "⚙️ <b>Status:</b> " + (product.isActive ? "🟢 <b>Aktif</b> (Tampil di katalog)" : "🔴 <b>Nonaktif</b> (Disembunyikan)") + "\n" +
    "📊 <b>Stok Sisa:</b> <b>" + (product.fulfillmentType === "CUSTOM" ? "Create by Order" : stock + " item") + "</b>\n" +
    "🛍️ <b>Terjual:</b> " + sold + " item\n" + desc + delivery;
  const keyboard=productActions(id,product.isActive,product.fulfillmentType);
  if(edit && ctx.callbackQuery?.message) await ctx.editMessageText(text,{parse_mode:"HTML",reply_markup:keyboard}).catch(()=>ctx.reply(text,{parse_mode:"HTML",reply_markup:keyboard}));
  else await ctx.reply(text,{parse_mode:"HTML",reply_markup:keyboard});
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
  for (const user of users) {
    const label = compact(user.username ? "@" + user.username : user.firstName, 22);
    keyboard.text("👤 " + label, "panel:user:" + user.telegramId).row();
  }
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

async function handleAction(ctx: AdminContext, input: string, gateway?: DynamicGoBizGateway): Promise<boolean> {
  const action = ctx.session.adminAction;
  if (!action) return false;

  if (action.type === "force_sub_toggle") {
    await BotConfigModel.findOneAndUpdate({}, { $set: { forceSubEnabled: !(await BotConfigModel.findOne().lean())?.forceSubEnabled } }, { upsert: true });
    ctx.session.adminAction = undefined;
    await renderBotSettings(ctx);
    return true;
  }
  if (action.type === "force_sub_remove") {
    await BotConfigModel.updateOne({}, { $pull: { forceSubTargets: { _id: action.targetId } } });
    ctx.session.adminAction = undefined;
    await renderBotSettings(ctx);
    return true;
  }
  if (action.type === "force_sub_add") {
    const parts = input.split("|").map(v => v.trim());
    if (parts.length < 4 || !["group", "channel"].includes(parts[0]!.toLowerCase())) {
      await ctx.reply("Format: <code>GROUP/CHANNEL | CHAT_ID | NAMA | LINK</code>", { parse_mode: "HTML" });
      return true;
    }
    const [type, chatId, name, link] = parts;
    if (!chatId || !name || !link) {
      await ctx.reply("Semua field wajib diisi: type, chat ID, nama, link.");
      return true;
    }
    await BotConfigModel.findOneAndUpdate({}, {
      $push: { forceSubTargets: { type: type!.toLowerCase(), chatId, name, link, enabled: true } },
    }, { upsert: true });
    ctx.session.adminAction = undefined;
    await ctx.reply("✅ Group/Channel Must Join berhasil ditambahkan.");
    await renderBotSettings(ctx);
    return true;
  }
  if (action.type === "testimonial_set") {
    const parts = input.split("|").map(v => v.trim());
    if (!parts[0]) { await ctx.reply("Format: <code>CHAT_ID | LINK</code>", { parse_mode: "HTML" }); return true; }
    await BotConfigModel.findOneAndUpdate({}, { $set: { testimonialChannel: parts[0], testimonialLink: parts[1] ?? "" } }, { upsert: true });
    ctx.session.adminAction = undefined;
    await renderBotSettings(ctx);
    return true;
  }
  if (action.type === "testimonial_link_set") {
    const link = input.trim();
    if (!(link.startsWith("https://") || link.startsWith("http://"))) {
      await ctx.reply("Link tidak valid. Gunakan URL yang diawali <code>https://</code> atau <code>http://</code>.", { parse_mode: "HTML" });
      return true;
    }
    await BotConfigModel.findOneAndUpdate({}, { $set: { testimonialLink: link } }, { upsert: true });
    ctx.session.adminAction = undefined;
    await renderBotSettings(ctx);
    return true;
  }
  if (action.type === "testimonial_toggle") {
    const current = await BotConfigModel.findOne().lean();
    await BotConfigModel.findOneAndUpdate({}, { $set: { testimonialEnabled: !current?.testimonialEnabled } }, { upsert: true });
    ctx.session.adminAction = undefined;
    await renderBotSettings(ctx);
    return true;
  }
  if (action.type === "audit_channel_set") {
    const parts = input.split("|").map(v => v.trim());
    if (!parts[0]) { await ctx.reply("Format: <code>CHAT_ID | LINK</code>", { parse_mode: "HTML" }); return true; }
    await BotConfigModel.findOneAndUpdate({}, { $set: { auditLogChannel: parts[0], auditLogLink: parts[1] ?? "" } }, { upsert: true });
    ctx.session.adminAction = undefined;
    await renderBotSettings(ctx);
    return true;
  }
  if (action.type === "audit_channel_toggle") {
    const current = await BotConfigModel.findOne().lean();
    await BotConfigModel.findOneAndUpdate({}, { $set: { auditLogEnabled: !current?.auditLogEnabled } }, { upsert: true });
    ctx.session.adminAction = undefined;
    await renderBotSettings(ctx);
    return true;
  }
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
  if (action.type === "adjust_balance") {
    const amount = Number(input.trim().replace(/[^0-9-]/g, ""));
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      await ctx.reply("Nominal tidak valid. Kirim angka positif, contoh: <code>50000</code>.", { parse_mode: "HTML" });
      return true;
    }

    const filter = action.mode === "dec"
      ? { telegramId: action.telegramId, balance: { $gte: amount } }
      : { telegramId: action.telegramId };
    const update = { $inc: { balance: action.mode === "inc" ? amount : -amount } };
    const user = await UserModel.findOneAndUpdate(filter, update, { new: true }).lean();
    if (!user) {
      await ctx.reply(action.mode === "dec" ? "❌ Saldo user tidak cukup atau user tidak ditemukan." : "❌ User tidak ditemukan.");
      return true;
    }

    ctx.session.adminAction = undefined;
    await writeAdminAudit({
      actorId: String(ctx.from?.id ?? "unknown"),
      action: action.mode === "inc" ? "USER_BALANCE_CREDIT" : "USER_BALANCE_DEBIT",
      resource: "user",
      resourceId: action.telegramId,
      metadata: { amount, balanceAfter: user.balance },
    });
    await ctx.reply(
      (action.mode === "inc" ? "✅ Saldo ditambah." : "✅ Saldo dikurangi.") +
        "\n\n👤 <code>" + escapeHtml(user.telegramId) + "</code>" +
        "\n💰 Saldo sekarang: <b>Rp" + user.balance.toLocaleString("id-ID") + "</b>",
      { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("👤 User Detail", "panel:user:" + user.telegramId).text("👥 Users", "panel:users:1") },
    );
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
    const product = await ProductModel.findById(action.productId).select("name category price description deliveryMessage warrantyDuration warrantyUnit maxClaims isActive fulfillmentType").lean();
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
          .text("📂 Kategori", "panel:edit:" + action.productId + ":category")
          .row()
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
    if (field === "category") {
      const value = input.trim();
      if (!value || value.length > 100) {
        await ctx.reply("Kategori tidak valid. Kirim 1–100 karakter.");
        return true;
      }
      update = { category: value };
      label = "kategori";
    } else if (field === "price") {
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
      const match = input.trim().toLowerCase().match(/^(\d+)\s*(jam|hari|minggu|bulan|h|d|w|m)?$/);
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
    const parts = input.trim().split(/\s+/);
    if (parts.length !== 2) {
      await ctx.reply("Format: <code>5 14000</code> atau <code>10 20%</code>", { parse_mode: "HTML" });
      return true;
    }
    const minQty = Number(parts[0]);
    const rawPrice = parts[1] ?? "";
    const product = await ProductModel.findById(action.productId).select("price isActive fulfillmentType").lean();
    if (!product || !Number.isSafeInteger(minQty) || minQty < 2) {
      await ctx.reply("Tier bulk tidak valid.");
      return true;
    }
    let pricePerUnit = Number(rawPrice);
    if (rawPrice.endsWith("%")) {
      const pct = Number(rawPrice.slice(0, -1));
      if (!Number.isFinite(pct) || pct <= 0 || pct >= 100) {
        await ctx.reply("Persentase diskon harus 1% sampai 99%.");
        return true;
      }
      pricePerUnit = Math.round(product.price * (1 - pct / 100));
    }
    if (!Number.isSafeInteger(pricePerUnit) || pricePerUnit < 0 || pricePerUnit >= product.price) {
      await ctx.reply("Harga grosir harus valid dan lebih murah dari harga normal.");
      return true;
    }
    await addOrUpdateBulkDiscount(action.productId, minQty, pricePerUnit);
    ctx.session.adminAction = undefined;
    await ctx.reply("✅ Tier bulk ditambahkan/diperbarui.", { reply_markup: productActions(action.productId, product.isActive, product.fulfillmentType) });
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

  if (gateway && await handlePaymentAdminAction(ctx, input, gateway)) return true;
  if (await handleVpsAdminAction(ctx, input)) return true;
  return false;
}

export async function openAdminPanel(ctx: AdminContext): Promise<void> {
  await renderHome(ctx);
}

export function registerAdminPanel(bot: Bot<AdminContext>, gateway?: DynamicGoBizGateway): void {
  bot.command("panel", adminOnly, async (ctx) => {
    await renderHome(ctx);
  });

  bot.callbackQuery("panel:home", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.adminAction = undefined;
    await renderHome(ctx, true);
  });

  bot.callbackQuery("panel:settings", adminOnly, async (ctx) => { await ctx.answerCallbackQuery(); await renderBotSettings(ctx); });
  bot.callbackQuery("settings:force:toggle", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const current = await BotConfigModel.findOne().lean();
    await BotConfigModel.findOneAndUpdate({}, { $set: { forceSubEnabled: !current?.forceSubEnabled } }, { upsert: true });
    await renderBotSettings(ctx);
  });
  bot.callbackQuery("settings:force:add", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "force_sub_add" }, "🔒 <b>Tambah Must Join</b>\n\nFormat: <code>GROUP/CHANNEL | CHAT_ID | NAMA | LINK</code>\nContoh: <code>GROUP | -100123456 | Komunitas | https://t.me/komunitas</code>");
  });
  bot.callbackQuery(/^settings:force:remove:([a-f0-9]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Dihapus." });
    await BotConfigModel.updateOne({}, { $pull: { forceSubTargets: { _id: ctx.match[1] } } });
    await renderBotSettings(ctx);
  });
  bot.callbackQuery("settings:testimonial:toggle", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const current = await BotConfigModel.findOne().lean();
    await BotConfigModel.findOneAndUpdate({}, { $set: { testimonialEnabled: !current?.testimonialEnabled } }, { upsert: true });
    await renderBotSettings(ctx);
  });
  bot.callbackQuery("settings:testimonial:set", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "testimonial_set" }, "⭐ <b>Set Testimoni Channel</b>\n\nFormat: <code>CHAT_ID | LINK</code>");
  });
  bot.callbackQuery("settings:testimonial:link", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "testimonial_link_set" }, "🔗 <b>Set Link Channel Testimoni</b>\n\nKirim link publik/invite, contoh: <code>https://t.me/testimoni_store</code>.");
  });
  bot.callbackQuery("settings:testimonial:test", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const result = await sendVpsInstallTestimonialPreview(bot);
      await writeAdminAudit({
        actorId: String(ctx.from?.id ?? "unknown"),
        action: "TESTIMONIAL_PREVIEW_SENT",
        resource: "testimonial-channel",
        resourceId: result.chatId,
        metadata: { messageId: result.messageId },
      }).catch((auditError: unknown) => {
        console.error("[testimonial-preview-audit] failed:", auditError);
      });
      await ctx.reply(
        "✅ Pesan simulasi testimoni berhasil dikirim.\nChannel: <code>" + escapeHtml(result.chatId) +
        "</code>\nMessage ID: <code>" + result.messageId + "</code>\n\nPesan ditandai SIMULASI dan tidak membuat order palsu.",
        { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("⚙️ Kembali ke Settings", "panel:settings") },
      );
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      await ctx.reply("❌ Gagal mengirim testimoni: " + escapeHtml(reason), {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().text("⚙️ Kembali ke Settings", "panel:settings"),
      });
    }
  });
  bot.callbackQuery("settings:audit:toggle", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const current = await BotConfigModel.findOne().lean();
    await BotConfigModel.findOneAndUpdate({}, { $set: { auditLogEnabled: !current?.auditLogEnabled } }, { upsert: true });
    await renderBotSettings(ctx);
  });
  bot.callbackQuery("settings:audit:set", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, { type: "audit_channel_set" }, "🛡️ <b>Set Audit Log Channel</b>\n\nFormat: <code>CHAT_ID | LINK</code>");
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

  // Exact bot-tele Product admin callback aliases.
  bot.callbackQuery(/^dga_p_([a-f\d]{24})_(\d+)$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery(); await renderProduct(ctx, ctx.match[1], true); });
  bot.callbackQuery(/^dga_tgl_([a-f\d]{24})_(\d+)$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery(); const id=ctx.match[1]; const p=await ProductModel.findById(id).select("isActive").lean(); if(!p)return; await ProductModel.updateOne({_id:id},{$set:{isActive:!p.isActive}}); await renderProduct(ctx,id);
  });
  bot.callbackQuery(/^dga_category_([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const id = ctx.match[1];
    const p = await ProductModel.findById(id).select("name category").lean();
    if (!p) return;
    await ask(
      ctx,
      { type: "edit_product", productId: id, field: "category" },
      "📂 <b>Ubah Kategori Produk: " + escapeHtml(p.name) + "</b>\n\n" +
      "📂 Kategori saat ini: <b>" + escapeHtml(p.category || "Umum") + "</b>\n\n" +
      "Kirim kategori baru (maks. 100 karakter):",
    );
  });
  bot.callbackQuery(/^dga_price_([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery(); const id=ctx.match[1]; const p=await ProductModel.findById(id).select("name price").lean(); if(!p)return;
    await ask(ctx,{type:"edit_product",productId:id,field:"price"},"✏️ <b>Ubah Harga Produk: "+escapeHtml(p.name)+"</b>\nHarga saat ini: <b>Rp"+p.price.toLocaleString("id-ID")+"</b>\n\nKirimkan nominal harga baru (hanya angka):");
  });
  bot.callbackQuery(/^dga_desc_([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery(); const id=ctx.match[1]; const p=await ProductModel.findById(id).select("name description").lean(); if(!p)return;
    await ask(ctx,{type:"edit_product",productId:id,field:"description"},"✏️ <b>Ubah Deskripsi Produk: "+escapeHtml(p.name)+"</b>\n\n📝 Saat ini: "+(p.description?escapeHtml(p.description):"<i>(Belum ada deskripsi)</i>")+"\n\nKirim deskripsi baru atau <code>-</code> untuk kosongkan.");
  });
  bot.callbackQuery(/^dga_desc_clear_([a-f\d]{24})$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery({text:"Deskripsi dikosongkan."}); await ProductModel.updateOne({_id:ctx.match[1]},{$set:{description:""}}); await renderProduct(ctx,ctx.match[1]); });
  bot.callbackQuery(/^dga_delivmsg_([a-f\d]{24})$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery(); const id=ctx.match[1]; const p=await ProductModel.findById(id).select("name deliveryMessage").lean(); if(!p)return;
    await ask(ctx,{type:"edit_product",productId:id,field:"deliveryMessage"},"✏️ <b>Ubah Pesan Pengiriman Produk: "+escapeHtml(p.name)+"</b>\n\n💬 Saat ini: "+(p.deliveryMessage?escapeHtml(p.deliveryMessage):"<i>(Belum disetel)</i>")+"\n\nKirim pesan baru atau <code>-</code> untuk kosongkan.");
  });
  bot.callbackQuery(/^dga_delivmsg_clear_([a-f\d]{24})$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery({text:"Pesan pengiriman dikosongkan."}); await ProductModel.updateOne({_id:ctx.match[1]},{$set:{deliveryMessage:""}}); await renderProduct(ctx,ctx.match[1]); });
  bot.callbackQuery(/^dga_warr_([a-f\d]{24})(?:_(\d+))?$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery(); const id=ctx.match[1]; const p=await ProductModel.findById(id).select("name warrantyDuration warrantyUnit").lean(); if(!p)return;
    await ask(ctx,{type:"edit_product",productId:id,field:"warranty"},"🛡️ <b>Ubah Durasi Garansi: "+escapeHtml(p.name)+"</b>\n\nSaat ini: <b>"+(p.warrantyDuration>0?p.warrantyDuration+" "+p.warrantyUnit:"Tanpa Garansi")+"</b>\n\nContoh: <code>24 jam</code>, <code>7 hari</code>, <code>2 minggu</code>, <code>1 bulan</code>, <code>0</code>.");
  });
  bot.callbackQuery(/^dga_warr_clear_([a-f\d]{24})(?:_(\d+))?$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery({text:"Garansi dinonaktifkan."}); await ProductModel.updateOne({_id:ctx.match[1]},{$set:{warrantyDuration:0,warrantyUnit:"NONE"}}); await renderProduct(ctx,ctx.match[1]); });
  bot.callbackQuery(/^dga_mclm_([a-f\d]{24})(?:_(\d+))?$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery(); const id=ctx.match[1]; const p=await ProductModel.findById(id).select("name maxClaims").lean(); if(!p)return;
    await ask(ctx,{type:"edit_product",productId:id,field:"maxClaims"},"🔢 <b>Ubah Batas Maksimal Klaim: "+escapeHtml(p.name)+"</b>\n\nSaat ini: <b>"+(p.maxClaims??1)+"x klaim</b> per order.\n\nKirim angka baru:");
  });
  bot.callbackQuery(/^dga_stk_add_([a-f\d]{24})$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery(); const id=ctx.match[1]; const p=await ProductModel.findById(id).select("name").lean(); if(p) await ask(ctx,{type:"add_stock",productId:id},"📥 <b>Tambah Stok: "+escapeHtml(p.name)+"</b>\n\n1 baris = 1 item.\n<code>email|password</code>\n<code>email|password|accountCode|totpSecret</code>"); });
  bot.callbackQuery(/^dga_stk_view_([a-f\d]{24})_(\d+)$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery(); const id=ctx.match[1]; const page=Number(ctx.match[2]); const p=await getProductWithStock(id); if(!p)return;
    if(p.fulfillmentType==="CUSTOM") return void await ctx.reply("📦 <b>"+escapeHtml(p.name)+"</b>\n\nCreate by Order aktif. Produk ini tidak memakai stok.",{parse_mode:"HTML",reply_markup:productActions(id,p.isActive,p.fulfillmentType)});
    const d=await getUnsoldStockPaginated(id,page,5); const kb=new InlineKeyboard();
    let t="📦 <b>Kelola & Ambil Stok: "+escapeHtml(p.name)+"</b>\n────────────────────────\n\n📊 <b>Total Stok Tersedia:</b> <b>"+d.total+" item</b>\n";
    for(const [i,item] of d.items.entries()){const n=d.page*5+i+1; t+="<b>"+n+".</b> <code>"+escapeHtml(item.value.length>45?item.value.slice(0,42)+"...":item.value)+"</code>\n"; kb.text("📤 Ambil #"+n,"dga_stk_take_"+item._id+"_"+d.page).text("🔍 #"+n,"dga_stk_det_"+item._id+"_"+d.page).text("🗑️","dga_stk_del_"+item._id+"_"+d.page).row();}
    if(!d.total)t+="<i>Tidak ada stok yang tersedia saat ini.</i>\n";
    kb.text("⚡ Ambil 1 Teratas (FIFO)","dga_stk_take_first_"+id+"_"+d.page).text("🔢 Ambil N Stok...","dga_stk_take_n_"+id+"_"+d.page).row();
    if(d.page>0)kb.text("⬅️ Prev","dga_stk_view_"+id+"_"+(d.page-1)); if(d.page<d.totalPages-1)kb.text("Next ➡️","dga_stk_view_"+id+"_"+(d.page+1)); if(d.totalPages>1)kb.row();
    kb.text("📥 ➕ Tambah Stok","dga_stk_add_"+id).text("🧹 Kosongkan Semua","dga_stk_clr_"+id).row().text("🔙 Kembali ke Detail Produk","dga_p_"+id+"_"+d.page);
    await ctx.editMessageText(t,{parse_mode:"HTML",reply_markup:kb}).catch(()=>ctx.reply(t,{parse_mode:"HTML",reply_markup:kb}));
  });
  bot.callbackQuery(/^dga_stk_take_([a-f\d]{24})_(\d+)$/i, adminOnly, async (ctx) => { const item=await takeStockItem(ctx.match[1]); if(!item)return void await ctx.answerCallbackQuery({text:"⚠️ Item stok sudah tidak tersedia.",show_alert:true}); await ctx.answerCallbackQuery({text:"✅ 1 Item stok berhasil diambil!"}); await ctx.reply("📤 <b>1 Item Stok Berhasil Diambil & Dikeluarkan!</b>\n\n🔑 <b>Data Stok:</b>\n<code>"+escapeHtml(item.value)+"</code>",{parse_mode:"HTML",reply_markup:new InlineKeyboard().text("📦 Kelola Stok Lagi","dga_stk_view_"+item.productId+"_"+ctx.match[2]).text("🔙 Detail Produk","dga_p_"+item.productId+"_0")}); });
  bot.callbackQuery(/^dga_stk_take_first_([a-f\d]{24})_(\d+)$/i, adminOnly, async (ctx) => { const result=await takeStockBulk(ctx.match[1],1); if(!result.values.length)return void await ctx.answerCallbackQuery({text:"⚠️ Stok kosong.",show_alert:true}); await ctx.answerCallbackQuery({text:"✅ 1 Item stok FIFO berhasil diambil!"}); const value=result.values[0]!; await ctx.reply("📤 <b>1 Item Stok Teratas Berhasil Diambil!</b>\n\n🔑 <b>Data Stok:</b>\n<code>"+escapeHtml(value)+"</code>",{parse_mode:"HTML",reply_markup:new InlineKeyboard().text("📦 Kelola Stok Lagi","dga_stk_view_"+ctx.match[1]+"_"+ctx.match[2]).text("🔙 Detail Produk","dga_p_"+ctx.match[1]+"_0")}); });
  bot.callbackQuery(/^dga_stk_take_n_([a-f\d]{24})_(\d+)$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery(); const p=await getProductWithStock(ctx.match[1]); if(p) await ask(ctx,{type:"remove_stock",productId:ctx.match[1]},"📤 <b>Ambil Sejumlah N Stok: "+escapeHtml(p.name)+"</b>\n\nKetik jumlah stok yang ingin diambil: <code>1</code>, <code>5</code>, <code>10</code>"); });
  bot.callbackQuery(/^dga_stk_del_([a-f\d]{24})_(\d+)$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery(); const item=await getSingleStockItem(ctx.match[1]); const pid=item?String(item.productId):""; if(!await deleteStockItem(ctx.match[1]))return void await ctx.reply("⚠️ Item stok sudah tidak ditemukan."); if(pid)await ctx.reply("🗑️ <b>1 Item stok berhasil dihapus.</b>",{parse_mode:"HTML",reply_markup:new InlineKeyboard().text("📦 Kelola Stok","dga_stk_view_"+pid+"_"+ctx.match[2]).text("🔙 Detail Produk","dga_p_"+pid+"_0")}); });
  bot.callbackQuery(/^dga_stk_clr_([a-f\d]{24})$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery(); const id=ctx.match[1]; const p=await getProductWithStock(id); if(!p)return; await ctx.reply("⚠️ <b>Konfirmasi Kosongkan Stok</b>\n\nHapus semua stok belum terjual ("+p.stockCount+" item)?",{parse_mode:"HTML",reply_markup:new InlineKeyboard().text("🧹 Ya, Kosongkan Semua Stok","dga_stk_clrconf_"+id).row().text("❌ Batal","dga_p_"+id+"_0")}); });
  bot.callbackQuery(/^dga_stk_clrconf_([a-f\d]{24})$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery({text:"Stok berhasil dikosongkan."}); await clearStock(ctx.match[1]); await renderProduct(ctx,ctx.match[1]); });
  bot.callbackQuery(/^dga_bulk_([a-f\d]{24})(?:_(\d+))?$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery(); const id=ctx.match[1], page=ctx.match[2]?Number(ctx.match[2]):0; const p=await getProductWithStock(id); if(!p)return; const kb=new InlineKeyboard(); for(const t of p.bulkDiscounts)kb.text("🗑️ Hapus Tier (≥"+t.minQty+"x @ Rp"+t.pricePerUnit.toLocaleString("id-ID")+")","dga_bulk_del_"+id+"_"+t.minQty+"_"+page).row(); kb.text("➕ Tambah Tier Grosir","dga_bulk_add_"+id+"_"+page).row(); if(p.bulkDiscounts.length)kb.text("🧹 Hapus Semua Tier","dga_bulk_clr_"+id+"_"+page).row(); kb.text("🔙 Kembali ke Detail Produk","dga_p_"+id+"_"+page); await ctx.editMessageText("🏷️ <b>Kelola Diskon Grosir / Bulk Order: "+escapeHtml(p.name)+"</b>\n\n💰 <b>Harga Normal Satuan:</b> <b>Rp"+p.price.toLocaleString("id-ID")+"</b>\n\n"+(p.bulkDiscounts.length?p.bulkDiscounts.map(t=>"• Beli ≥ <b>"+t.minQty+" item</b> ➔ <b>Rp"+t.pricePerUnit.toLocaleString("id-ID")+"</b>/item").join("\n"):"<i>Belum ada tingkatan diskon grosir.</i>"),{parse_mode:"HTML",reply_markup:kb}); });
  bot.callbackQuery(/^dga_bulk_add_([a-f\d]{24})(?:_(\d+))?$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery(); await ask(ctx,{type:"bulk_add",productId:ctx.match[1]},"🏷️ Format: <code>minQty hargaPerUnit</code> atau <code>minQty persen%</code>"); });
  bot.callbackQuery(/^dga_bulk_del_([a-f\d]{24})_(\d+)(?:_(\d+))?$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery({text:"Tier grosir dihapus."}); await deleteBulkDiscount(ctx.match[1],Number(ctx.match[2])); await ctx.reply("✅ Tier grosir dihapus.",{reply_markup:new InlineKeyboard().text("🏷️ Bulk","dga_bulk_"+ctx.match[1]+"_"+(ctx.match[3]??"0")).text("🔙 Product","dga_p_"+ctx.match[1]+"_"+(ctx.match[3]??"0"))}); });
  bot.callbackQuery(/^dga_bulk_clr_([a-f\d]{24})_(\d+)$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery(); await ctx.reply("⚠️ <b>Hapus semua tier grosir?</b>",{parse_mode:"HTML",reply_markup:new InlineKeyboard().text("🧹 Ya, Hapus Semua Tier","dga_bulk_clrconf_"+ctx.match[1]+"_"+ctx.match[2]).row().text("❌ Batal","dga_bulk_"+ctx.match[1]+"_"+ctx.match[2])}); });
  bot.callbackQuery(/^dga_bulk_clrconf_([a-f\d]{24})_(\d+)$/i, adminOnly, async (ctx) => { await ctx.answerCallbackQuery({text:"Semua tier grosir berhasil dihapus."}); await clearBulkDiscounts(ctx.match[1]); await renderProduct(ctx,ctx.match[1]); });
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

  bot.callbackQuery(/^panel:user:(\d+)$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const telegramId = ctx.match[1];
    const user = await UserModel.findOne({ telegramId }).lean();
    if (!user) return void await ctx.reply("User tidak ditemukan.");

    const name = [user.firstName, user.lastName].filter(Boolean).join(" ") || "Tanpa Nama";
    const username = user.username ? "@" + user.username : "—";
    const text = [
      "👤 <b>USER DETAIL</b>",
      "━━━━━━━━━━━━━━━━━━━━",
      "",
      "🪪 ID: <code>" + escapeHtml(user.telegramId) + "</code>",
      "📛 Nama: <b>" + escapeHtml(name) + "</b>",
      "🔗 Username: " + escapeHtml(username),
      "💰 Saldo: <b>Rp" + user.balance.toLocaleString("id-ID") + "</b>",
    ].join("\n");

    const keyboard = new InlineKeyboard()
      .text("➕ Tambah Saldo", "panel:balance:inc:" + telegramId)
      .text("➖ Kurangi Saldo", "panel:balance:dec:" + telegramId)
      .row()
      .text("⬅️ Users", "panel:users:1")
      .text("⬅️ Panel", "panel:home");
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
  });

  bot.callbackQuery(/^panel:balance:(inc|dec):(\d+)$/i, adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    const mode = ctx.match[1] as "inc" | "dec";
    const telegramId = ctx.match[2];
    const user = await UserModel.findOne({ telegramId }).lean();
    if (!user) return void await ctx.reply("User tidak ditemukan.");
    await ask(
      ctx,
      { type: "adjust_balance", telegramId, mode },
      (mode === "inc" ? "➕ <b>TAMBAH SALDO</b>" : "➖ <b>KURANGI SALDO</b>") +
        "\n\n👤 " + escapeHtml(user.firstName || user.username || telegramId) +
        "\n💰 Saldo saat ini: <b>Rp" + user.balance.toLocaleString("id-ID") + "</b>" +
        "\n\nKirim nominal, contoh: <code>50000</code>",
    );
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

  async function startBroadcastCompose(ctx: AdminContext): Promise<void> {
    if (isBroadcastRunning()) {
      await ctx.reply("⏳ Broadcast lain sedang berjalan. Tunggu sampai selesai.", {
        reply_markup: new InlineKeyboard().text("⬅️ Panel", "panel:home"),
      });
      return;
    }

    const recipients = await getRegisteredUserTelegramIds();
    if (recipients.length === 0) {
      ctx.session.adminAction = undefined;
      await ctx.reply("👥 Belum ada user terdaftar untuk dikirimi broadcast.", {
        reply_markup: new InlineKeyboard().text("⬅️ Panel", "panel:home"),
      });
      return;
    }

    await ask(
      ctx,
      { type: "broadcast_compose" },
      [
        "📢 <b>BROADCAST KE USER TERDAFTAR</b>",
        "━━━━━━━━━━━━━━━━━━━━",
        "",
        "👥 Target saat ini: <b>" + recipients.length.toLocaleString("id-ID") + "</b> user terdaftar",
        "",
        "Kirim pesan yang ingin di-broadcast sekarang.",
        "Mendukung <b>teks</b> (format Telegram ikut terkirim), <b>foto</b>, <b>video</b>, <b>dokumen</b>, atau media lain.",
        "",
        "Kirim <code>/batal</code> atau klik tombol di bawah untuk membatalkan.",
      ].join("\n"),
    );
  }

  async function promptBroadcastConfirmation(
    ctx: AdminContext,
    payload: BroadcastPayload,
    replyToMessageId?: number,
  ): Promise<void> {
    const recipients = await getRegisteredUserTelegramIds();
    if (recipients.length === 0) {
      ctx.session.adminAction = undefined;
      await ctx.reply("👥 Belum ada user terdaftar untuk dikirimi broadcast.", {
        reply_markup: new InlineKeyboard().text("⬅️ Panel", "panel:home"),
      });
      return;
    }

    ctx.session.adminAction = {
      type: "broadcast_confirm",
      payload,
      targetCount: recipients.length,
    };

    const previewLines = payload.kind === "text"
      ? ["", "📝 <b>Preview Pesan:</b>", escapeHtml(payload.text.slice(0, 1000))]
      : ["", "📌 Pesan di atas akan disalin dan dikirim persis seperti aslinya."];

    const text = [
      "📢 <b>KONFIRMASI BROADCAST</b>",
      "━━━━━━━━━━━━━━━━━━━━",
      "",
      "👥 Target penerima: <b>" + recipients.length.toLocaleString("id-ID") + "</b> user terdaftar",
      ...previewLines,
      "",
      "Lanjut kirim broadcast sekarang?",
    ].join("\n");

    const keyboard = new InlineKeyboard()
      .text("✅ Kirim Sekarang", "panel:broadcast:send")
      .row()
      .text("✏️ Ganti Pesan", "panel:broadcast")
      .text("❌ Batal", "panel:cancel");

    await ctx.reply(text, {
      parse_mode: "HTML",
      reply_markup: keyboard,
      ...(replyToMessageId ? { reply_parameters: { message_id: replyToMessageId } } : {}),
    });
  }

  bot.command("broadcast", adminOnly, async (ctx) => {
    const rawText = ctx.match?.trim();
    if (rawText) {
      await promptBroadcastConfirmation(ctx, { kind: "text", text: rawText });
      return;
    }
    await startBroadcastCompose(ctx);
  });

  bot.callbackQuery("panel:broadcast", adminOnly, async (ctx) => {
    await ctx.answerCallbackQuery();
    await startBroadcastCompose(ctx);
  });

  bot.callbackQuery("panel:broadcast:send", adminOnly, async (ctx) => {
    const pending = ctx.session.adminAction;
    if (!pending || pending.type !== "broadcast_confirm") {
      await ctx.answerCallbackQuery({ text: "Sesi broadcast sudah berakhir. Silakan mulai ulang.", show_alert: true });
      return;
    }
    if (isBroadcastRunning()) {
      await ctx.answerCallbackQuery({ text: "Broadcast lain sedang berjalan.", show_alert: true });
      return;
    }

    const recipients = await getRegisteredUserTelegramIds();
    if (recipients.length === 0) {
      ctx.session.adminAction = undefined;
      await ctx.answerCallbackQuery({ text: "Belum ada user terdaftar.", show_alert: true });
      return;
    }

    const actorId = String(ctx.from?.id ?? "unknown");
    const chatId = ctx.chat?.id;
    const payload = pending.payload;
    ctx.session.adminAction = undefined;

    await ctx.answerCallbackQuery({ text: "Memulai broadcast..." });

    const statusText = [
      "📢 <b>BROADCAST BERJALAN</b>",
      "━━━━━━━━━━━━━━━━━━━━",
      "",
      "👥 Target: <b>" + recipients.length.toLocaleString("id-ID") + "</b> user",
      "⏳ Progres: <b>0 / " + recipients.length.toLocaleString("id-ID") + "</b>",
    ].join("\n");

    let statusMessageId: number | undefined;
    if (ctx.callbackQuery?.message && chatId !== undefined) {
      try {
        await ctx.editMessageText(statusText, { parse_mode: "HTML" });
        statusMessageId = ctx.callbackQuery.message.message_id;
      } catch {
        const sent = await ctx.reply(statusText, { parse_mode: "HTML" });
        statusMessageId = sent.message_id;
      }
    } else if (chatId !== undefined) {
      const sent = await ctx.reply(statusText, { parse_mode: "HTML" });
      statusMessageId = sent.message_id;
    }

    void runExclusiveBroadcast(async () => {
      try {
        const result = await broadcastToRecipients(bot.api, recipients, payload, {
          onProgress: async (progress) => {
            if (chatId === undefined || statusMessageId === undefined) return;
            const progressText = [
              "📢 <b>BROADCAST BERJALAN</b>",
              "━━━━━━━━━━━━━━━━━━━━",
              "",
              "⏳ Progres: <b>" + progress.processed.toLocaleString("id-ID") + " / " + progress.total.toLocaleString("id-ID") + "</b>",
              "✅ Terkirim: <b>" + progress.sent.toLocaleString("id-ID") + "</b>",
              "🚫 Diblokir/Tidak Aktif: <b>" + progress.blocked.toLocaleString("id-ID") + "</b>",
              "❌ Gagal Lainnya: <b>" + progress.failed.toLocaleString("id-ID") + "</b>",
            ].join("\n");
            await bot.api.editMessageText(chatId, statusMessageId, progressText, { parse_mode: "HTML" }).catch(() => undefined);
          },
        });

        await writeAdminAudit({
          actorId,
          action: "BROADCAST_SENT",
          resource: "broadcast",
          resourceId: payload.kind === "copy" ? String(payload.messageId) : "text",
          metadata: {
            kind: payload.kind,
            total: result.total,
            sent: result.sent,
            blocked: result.blocked,
            failed: result.failed,
            durationMs: result.durationMs,
          },
        }).catch((auditError: unknown) => {
          console.error("[broadcast-audit] failed:", auditError);
        });

        const durationSec = (result.durationMs / 1000).toFixed(1);
        const doneText = [
          "✅ <b>BROADCAST SELESAI</b>",
          "━━━━━━━━━━━━━━━━━━━━",
          "",
          "👥 Total Target: <b>" + result.total.toLocaleString("id-ID") + "</b>",
          "✅ Terkirim: <b>" + result.sent.toLocaleString("id-ID") + "</b>",
          "🚫 Diblokir / Tidak Aktif: <b>" + result.blocked.toLocaleString("id-ID") + "</b>",
          "❌ Gagal Lainnya: <b>" + result.failed.toLocaleString("id-ID") + "</b>",
          "⏱️ Durasi: <b>" + durationSec + " detik</b>",
        ].join("\n");

        const doneKeyboard = new InlineKeyboard()
          .text("📢 Broadcast Lagi", "panel:broadcast")
          .text("⬅️ Panel", "panel:home");

        if (chatId !== undefined && statusMessageId !== undefined) {
          await bot.api
            .editMessageText(chatId, statusMessageId, doneText, { parse_mode: "HTML", reply_markup: doneKeyboard })
            .catch(async () => {
              await bot.api.sendMessage(chatId, doneText, { parse_mode: "HTML", reply_markup: doneKeyboard }).catch(() => undefined);
            });
        }
      } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error);
        console.error("[broadcast] failed:", error);
        if (chatId !== undefined) {
          await bot.api.sendMessage(
            chatId,
            "❌ <b>BROADCAST GAGAL</b>\n\n" + escapeHtml(reason),
            { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("⬅️ Panel", "panel:home") },
          ).catch(() => undefined);
        }
      }
    }).catch((error: unknown) => {
      console.error("[broadcast] exclusive runner error:", error);
    });
  });

  bot.on("message", async (ctx, next) => {
    if (!ctx.from || ctx.session.adminAction?.type !== "broadcast_compose") {
      return next();
    }

    let authorized = false;
    await adminOnly(ctx, async () => {
      authorized = true;
    });
    if (!authorized) return;

    const text = ctx.message.text?.trim();
    if (text && text.startsWith("/")) {
      if (text.toLowerCase() === "/batal" || text.toLowerCase() === "/cancel") {
        ctx.session.adminAction = undefined;
        await ctx.reply("❌ Broadcast dibatalkan.", {
          reply_markup: new InlineKeyboard().text("⬅️ Panel", "panel:home"),
        });
      }
      return;
    }

    await promptBroadcastConfirmation(
      ctx,
      { kind: "copy", fromChatId: ctx.chat.id, messageId: ctx.message.message_id },
      ctx.message.message_id,
    );
  });

  if (gateway) registerPaymentAdminPanel(bot, gateway);
  registerVpsAdminPanel(bot);

  bot.on("message:text", adminOnly, async (ctx) => {
    if (!ctx.from || ctx.message.text.startsWith("/")) return;
    if (!ctx.session.adminAction) return;
    await handleAction(ctx, ctx.message.text, gateway);
  });
}