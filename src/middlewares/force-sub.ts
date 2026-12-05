import type { Context, MiddlewareFn } from "grammy";
import { BotConfigModel } from "../database/models/index.js";
import { loadConfig } from "../config/env.js";

const memberCache = new Map<string, { member: boolean; expiresAt: number }>();

function isAdmin(ctx: Context): boolean {
  const config = loadConfig();
  return Boolean(ctx.from && config.adminTelegramIds.has(String(ctx.from.id)));
}

export const forceSubMiddleware: MiddlewareFn<Context> = async (ctx, next) => {
  if (ctx.chat?.type !== "private" || !ctx.from || isAdmin(ctx)) return next();

  const settings = await BotConfigModel.findOne().lean();
  if (!settings?.forceSubEnabled || !settings.forceSubTargets?.length) return next();

  if (ctx.callbackQuery?.data === "forcesub_check") {
    const missing = await getMissingTargets(ctx, settings.forceSubTargets);
    await ctx.answerCallbackQuery(
      missing.length
        ? { text: "❌ Kamu belum join semua yang diwajibkan.", show_alert: true }
        : { text: "✅ Semua sudah terverifikasi!" },
    ).catch(() => undefined);
    if (!missing.length) {
      try { await ctx.deleteMessage(); } catch {}
      await ctx.reply("✅ Semua sudah terverifikasi. Sekarang ketik /start untuk masuk.");
    }
    return;
  }

  const missing = await getMissingTargets(ctx, settings.forceSubTargets);
  if (!missing.length) return next();

  const lines = missing.map((target) => {
    const label = target.type === "group" ? "Join Group" : "Follow Channel";
    const icon = target.type === "group" ? "👥" : "📢";
    return { target, label: `${icon} ${label}` };
  });

  const text =
    `🔒 <b>WAJIB BERGABUNG</b>\n━━━━━━━━━━━━━━━━━━━━\n\n` +
    `Sebelum menggunakan bot, kamu wajib bergabung ke semua grup/channel berikut:\n\n` +
    lines.map((item) => `• ${escapeHtml(item.target.name)}`).join("\n") +
    `\n\nSetelah semuanya selesai, tekan <b>“Saya Sudah Join”</b>.`;

  const keyboard: any = { inline_keyboard: [] };
  for (const item of lines) {
    if (item.target.link) keyboard.inline_keyboard.push([{ text: item.label, url: item.target.link }]);
  }
  keyboard.inline_keyboard.push([{ text: "🔄 Saya Sudah Join", callback_data: "forcesub_check" }]);

  if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery({ text: "⚠️ Wajib bergabung terlebih dahulu.", show_alert: true }).catch(() => undefined);
    try {
      await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: keyboard });
    } catch {
      await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
    }
  } else {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
  }
};

async function getMissingTargets(ctx: Context, targets: Array<{ chatId: string; type: string; name: string; link: string; enabled: boolean }>) {
  const missing: typeof targets = [];
  for (const target of targets) {
    if (!target.enabled) continue;
    const key = `${target.chatId}:${ctx.from?.id}`;
    const cached = memberCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      if (!cached.member) missing.push(target);
      continue;
    }

    try {
      const member = await ctx.api.getChatMember(target.chatId, ctx.from!.id);
      const joined =
        ["creator", "administrator", "member"].includes(member.status) ||
        (member.status === "restricted" && (member as any).is_member !== false);
      memberCache.set(key, { member: joined, expiresAt: Date.now() + (joined ? 180_000 : 10_000) });
      if (!joined) missing.push(target);
    } catch (error) {
      console.error("[force-sub] membership check failed:", target.chatId, error);
      memberCache.set(key, { member: false, expiresAt: Date.now() + 5_000 });
      missing.push(target);
    }
  }
  return missing;
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
