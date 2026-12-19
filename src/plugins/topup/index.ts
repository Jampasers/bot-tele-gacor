import crypto from "node:crypto";
import mongoose from "mongoose";
import { Bot, InlineKeyboard, InputFile } from "grammy";
import { PaymentModel, UserModel } from "../../database/models/index.js";
import type { DynamicGoBizGateway } from "../../modules/payments/settings.js";
import type { AdminContext } from "../../modules/admin/panel.js";
import { allocateUniqueAmount } from "../../modules/payments/settlement.js";
import { applyTopupSettlement } from "../../modules/payments/apply-settlement.js";

const MIN_TOPUP_IDR = 1_000;
const MAX_TOPUP_IDR = 50_000_000;
const PRESET_AMOUNTS = [10_000, 25_000, 50_000, 100_000, 250_000, 500_000] as const;

export function parseTopupAmount(raw: string): number | null {
  const digits = raw.replace(/[^\d]/g, "");
  if (!digits) return null;
  const value = Number.parseInt(digits, 10);
  if (!Number.isSafeInteger(value) || value < MIN_TOPUP_IDR || value > MAX_TOPUP_IDR) {
    return null;
  }
  return value;
}

export async function showTopupMenu(ctx: AdminContext): Promise<void> {
  const telegramId = ctx.from ? String(ctx.from.id) : "";
  const user = telegramId
    ? await UserModel.findOne({ telegramId }).select("balance").lean()
    : null;
  const balance = user?.balance ?? 0;

  const kb = new InlineKeyboard();
  for (let i = 0; i < PRESET_AMOUNTS.length; i += 2) {
    const left = PRESET_AMOUNTS[i]!;
    const right = PRESET_AMOUNTS[i + 1];
    kb.text("Rp" + left.toLocaleString("id-ID"), "topup:preset:" + left);
    if (right) kb.text("Rp" + right.toLocaleString("id-ID"), "topup:preset:" + right);
    kb.row();
  }
  kb.text("✏️ Nominal Lain", "topup:custom").row();
  kb.text("🏠 Menu Utama", "main-menu");

  await ctx.reply(
    "💳 <b>TOPUP SALDO (QRIS)</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━\n\n" +
    "💰 Saldo saat ini: <b>Rp" + balance.toLocaleString("id-ID") + "</b>\n\n" +
    "Pilih nominal topup di bawah atau masukkan nominal sendiri (minimal Rp1.000).\n" +
    "<i>Saldo masuk otomatis setelah pembayaran QRIS terdeteksi.</i>",
    { parse_mode: "HTML", reply_markup: kb },
  );
}

async function createTopupInvoice(ctx: AdminContext, gateway: DynamicGoBizGateway, baseAmount: number): Promise<void> {
  if (!ctx.from) return;
  const telegramId = String(ctx.from.id);

  let activeMerchantId: string;
  try {
    activeMerchantId = await gateway.getActiveMerchantId();
  } catch (error: unknown) {
    await ctx.reply("❌ " + (error instanceof Error ? error.message : String(error)));
    return;
  }

  const existing = await PaymentModel.find({
    status: "PENDING",
    expiresAt: { $gt: new Date() },
  }).select("amount").lean();
  const reserved = new Set(existing.map((p) => p.amount));
  const amount = allocateUniqueAmount(baseAmount, reserved);
  const uniqueCode = amount - baseAmount;
  const reference = "TOPUP-" + crypto.randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase();

  let invoice: Awaited<ReturnType<DynamicGoBizGateway["createInvoice"]>>;
  try {
    invoice = await gateway.createInvoice({ amount, reference });
  } catch (error: unknown) {
    await ctx.reply(
      "❌ Gagal membuat QRIS topup: " + (error instanceof Error ? error.message : String(error)),
    );
    return;
  }

  const payment = await PaymentModel.create({
    orderId: new mongoose.Types.ObjectId(),
    kind: "TOPUP",
    telegramId,
    provider: "gobiz",
    providerReference: reference,
    merchantId: activeMerchantId,
    amount,
    baseAmount,
    uniqueCode,
    status: "PENDING",
    expiresAt: invoice.expiresAt,
    qrisPayload: invoice.payload,
    qrisImage: invoice.imageDataUri,
  });

  const caption =
    "💳 <b>TOPUP SALDO VIA QRIS</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━\n\n" +
    "🧾 Ref: <code>" + reference + "</code>\n" +
    "💵 Nominal: Rp" + baseAmount.toLocaleString("id-ID") + "\n" +
    "🔢 Kode Unik: +Rp" + uniqueCode.toLocaleString("id-ID") + "\n" +
    "━━━━━━━━━━━━━━━━━━━━\n" +
    "💳 <b>TOTAL TRANSFER: <code>Rp" + amount.toLocaleString("id-ID") + "</code></b>\n" +
    "━━━━━━━━━━━━━━━━━━━━\n\n" +
    "⚠️ Transfer dengan nominal <b>TEPAT Rp" + amount.toLocaleString("id-ID") + "</b> agar otomatis terdeteksi.\n" +
    "<i>Seluruh nominal termasuk kode unik (+Rp" + uniqueCode.toLocaleString("id-ID") + ") otomatis masuk ke saldo akun Anda.</i>\n\n" +
    "⏱ Berlaku sampai: " + invoice.expiresAt.toLocaleString("id-ID");

  const kb = new InlineKeyboard()
    .text("✅ Saya Sudah Bayar", "topup:check:" + String(payment._id))
    .row()
    .text("❌ Batal", "topup:cancel:" + String(payment._id));

  await ctx.replyWithPhoto(
    new InputFile(Buffer.from(invoice.imageDataUri.split(",")[1] ?? "", "base64"), "topup-qris.png"),
    { caption, parse_mode: "HTML", reply_markup: kb },
  );
}

export function registerTopupHandlers(bot: Bot<AdminContext>, gateway: DynamicGoBizGateway): void {
  bot.callbackQuery("menu_topup", async (ctx) => {
    await ctx.answerCallbackQuery();
    await showTopupMenu(ctx);
  });

  bot.callbackQuery(/^topup:preset:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Menyiapkan QRIS..." });
    const amount = parseTopupAmount(ctx.match[1] ?? "");
    if (!amount) return void await ctx.reply("❌ Nominal topup tidak valid.");
    await createTopupInvoice(ctx, gateway, amount);
  });

  bot.callbackQuery("topup:custom", async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.userAction = { type: "topup_amount" };
    await ctx.reply(
      "✏️ <b>NOMINAL TOPUP</b>\n\n" +
      "Kirim nominal topup dalam Rupiah (minimal Rp1.000, maksimal Rp50.000.000).\n" +
      "Contoh: <code>35000</code>\n\n" +
      "Ketik <code>/batal</code> untuk membatalkan.",
      { parse_mode: "HTML" },
    );
  });

  bot.callbackQuery(/^topup:check:([a-f\d]{24})$/i, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Mengecek pembayaran..." });
    if (!ctx.from) return;
    const telegramId = String(ctx.from.id);
    const payment = await PaymentModel.findOne({ _id: ctx.match[1], kind: "TOPUP" }).lean();
    if (!payment || payment.telegramId !== telegramId) {
      return void await ctx.reply("Invoice topup tidak ditemukan.");
    }
    if (payment.status === "PAID") {
      return void await ctx.reply("✅ Topup ini sudah terkonfirmasi dan saldo sudah ditambahkan.");
    }
    if (payment.status !== "PENDING") {
      return void await ctx.reply("⚠️ Invoice topup sudah tidak aktif (" + payment.status + ").");
    }
    if (payment.expiresAt.getTime() <= Date.now()) {
      await PaymentModel.updateOne({ _id: payment._id, status: "PENDING" }, { $set: { status: "EXPIRED" } });
      return void await ctx.reply("⏱ Invoice topup sudah kedaluwarsa. Silakan buat topup baru.");
    }
    let settlement: Awaited<ReturnType<DynamicGoBizGateway["getPaymentStatus"]>>;
    try {
      settlement = await gateway.getPaymentStatus({
        amount: payment.amount,
        createdAt: payment.createdAt,
        expiresAt: payment.expiresAt,
        merchantId: payment.merchantId,
      });
    } catch (error: unknown) {
      return void await ctx.reply(
        "⚠️ Gagal menghubungi GoBiz: " + (error instanceof Error ? error.message : String(error)),
      );
    }
    if (!settlement) {
      return void await ctx.reply("⏳ Pembayaran belum terdeteksi. Pastikan nominal transfer tepat Rp" + payment.amount.toLocaleString("id-ID") + ".");
    }
    const result = await applyTopupSettlement({
      paymentId: String(payment._id),
      telegramId,
      transactionId: settlement.transactionId,
      settlement,
    });
    if (!result.applied) {
      return void await ctx.reply("⚠️ Pembayaran sudah diproses sebelumnya.");
    }
    await ctx.reply(
      "✅ <b>TOPUP BERHASIL!</b>\n\n" +
      "🧾 Ref: <code>" + payment.providerReference + "</code>\n" +
      "💵 Saldo masuk: <b>+Rp" + result.creditedAmount.toLocaleString("id-ID") + "</b>\n" +
      "💰 Saldo sekarang: <b>Rp" + result.newBalance.toLocaleString("id-ID") + "</b>",
      { parse_mode: "HTML" },
    );
  });

  bot.callbackQuery(/^topup:cancel:([a-f\d]{24})$/i, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Membatalkan topup..." });
    if (!ctx.from) return;
    const telegramId = String(ctx.from.id);
    const updated = await PaymentModel.findOneAndUpdate(
      { _id: ctx.match[1], kind: "TOPUP", telegramId, status: "PENDING" },
      { $set: { status: "CANCELLED" } },
      { new: true },
    ).lean();
    if (!updated) {
      return void await ctx.reply("⚠️ Invoice topup ini sudah tidak bisa dibatalkan.");
    }
    await ctx.reply("❌ Invoice topup <code>" + updated.providerReference + "</code> dibatalkan.", { parse_mode: "HTML" });
  });

  bot.on("message:text", async (ctx, next) => {
    if (ctx.session.userAction?.type !== "topup_amount") return next();
    const raw = ctx.message.text.trim();
    if (raw.toLowerCase() === "/batal") {
      ctx.session.userAction = undefined;
      await ctx.reply("❌ Topup dibatalkan.");
      return;
    }
    const amount = parseTopupAmount(raw);
    if (!amount) {
      await ctx.reply("❌ Nominal tidak valid. Masukkan angka antara Rp1.000 sampai Rp50.000.000 (atau ketik /batal).");
      return;
    }
    ctx.session.userAction = undefined;
    await createTopupInvoice(ctx, gateway, amount);
  });
}
