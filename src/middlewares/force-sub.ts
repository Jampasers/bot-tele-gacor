import type { Context, MiddlewareFn } from "grammy";
import { loadConfig } from "../config/env.js";

const config = loadConfig();
const memberCache = new Map<string, { member: boolean; expiresAt: number }>();

function isAdmin(ctx: Context): boolean {
  return Boolean(ctx.from && config.adminTelegramIds.has(String(ctx.from.id)));
}

export const forceSubMiddleware: MiddlewareFn<Context> = async (ctx, next) => {
  if (ctx.chat?.type !== "private" || !ctx.from || isAdmin(ctx)) return next();

  if (!config.FORCE_SUB_ENABLED || !config.FORCE_SUB_CHANNEL) return next();

  if (ctx.callbackQuery?.data === "forcesub_check") {
    const result = await checkMembership(ctx, true);
    await ctx.answerCallbackQuery(
      result ? { text: "✅ Verifikasi berhasil!" } : {
        text: "❌ Kamu belum join channel. Join dulu lalu coba lagi.",
        show_alert: true,
      },
    ).catch(() => undefined);
    if (result) {
      try { await ctx.deleteMessage(); } catch {}
      await ctx.reply("✅ Kamu sudah terverifikasi. Sekarang ketik /start untuk masuk.");
    }
    return;
  }

  const joined = await checkMembership(ctx);
  if (joined) return next();

  const link = config.FORCE_SUB_LINK || (
    config.FORCE_SUB_CHANNEL.startsWith("@")
      ? `https://t.me/${config.FORCE_SUB_CHANNEL.slice(1)}`
      : ""
  );
  const name = config.FORCE_SUB_NAME || "Channel Resmi";
  const text =
    `📢 <b>WAJIB JOIN CHANNEL</b>\n━━━━━━━━━━━━━━━━━━━━\n\n` +
    `Sebelum menggunakan bot, kamu wajib join <b>${escapeHtml(name)}</b> terlebih dahulu.\n\n` +
    `Setelah join, tekan tombol <b>“Saya Sudah Join”</b>.`;

  const keyboard: any = { inline_keyboard: [] };
  if (link) keyboard.inline_keyboard.push([{ text: "📢 Join Channel", url: link }]);
  keyboard.inline_keyboard.push([{ text: "🔄 Saya Sudah Join", callback_data: "forcesub_check" }]);

  if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery({ text: "⚠️ Wajib join channel terlebih dahulu.", show_alert: true }).catch(() => undefined);
    try {
      await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: keyboard });
    } catch {
      await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
    }
  } else {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
  }
};

async function checkMembership(ctx: Context, bypassCache = false): Promise<boolean> {
  const channel = config.FORCE_SUB_CHANNEL;
  if (!channel || !ctx.from) return true;
  const key = `${channel}:${ctx.from.id}`;
  const cached = memberCache.get(key);
  if (!bypassCache && cached && cached.expiresAt > Date.now()) return cached.member;

  try {
    const member = await ctx.api.getChatMember(channel, ctx.from.id);
    const joined = ["creator", "administrator", "member"].includes(member.status) ||
      (member.status === "restricted" && (member as any).is_member !== false);
    memberCache.set(key, { member: joined, expiresAt: Date.now() + (joined ? 180_000 : 10_000) });
    return joined;
  } catch (error) {
    console.error("[force-sub] membership check failed:", error);
    return false;
  }
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
