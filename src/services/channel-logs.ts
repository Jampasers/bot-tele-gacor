import { Bot } from "grammy";
import { BotConfigModel } from "../models/BotConfig.js";

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export interface ForceSubResult {
  isMember: boolean;
  channelName: string;
  channelLink: string;
  channelId: string;
  error?: string;
}

export async function checkForceSub(bot: Bot<any>, userId: number | string): Promise<ForceSubResult> {
  const config = await BotConfigModel.findOne().lean();
  const target = config?.forceSubTargets?.find((item) => item.enabled);
  if (!config?.forceSubEnabled || !target) {
    return { isMember: true, channelName: target?.name ?? "Channel Resmi", channelLink: target?.link ?? "", channelId: target?.chatId ?? "" };
  }
  try {
    const member = await bot.api.getChatMember(target.chatId, Number(userId));
    const isMember =
      member.status === "creator" ||
      member.status === "administrator" ||
      member.status === "member" ||
      (member.status === "restricted" && (member as any).is_member !== false);
    return { isMember, channelName: target.name, channelLink: target.link, channelId: target.chatId };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[force-sub] getChatMember failed:", message);
    return { isMember: false, channelName: target.name, channelLink: target.link, channelId: target.chatId, error: message };
  }
}

export async function sendAuditChannelLog(
  bot: Bot<any>,
  input: { actorId: string; action: string; resource: string; resourceId: string; metadata?: Record<string, string | number | boolean> },
): Promise<void> {
  const config = await BotConfigModel.findOne().lean();
  if (!config?.auditLogEnabled || !config.auditLogChannel) return;
  const metadata = input.metadata
    ? Object.entries(input.metadata).map(([key, value]) => `\n• <b>${escapeHtml(key)}:</b> <code>${escapeHtml(String(value))}</code>`).join("")
    : "";
  const text =
    `🛡️ <b>[AUDIT ADMIN]</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
    `👮 <b>Admin ID:</b> <code>${escapeHtml(input.actorId)}</code>\n` +
    `⚙️ <b>Action:</b> <code>${escapeHtml(input.action)}</code>\n` +
    `📦 <b>Resource:</b> <code>${escapeHtml(input.resource)}</code>\n` +
    `🆔 <b>Resource ID:</b> <code>${escapeHtml(input.resourceId)}</code>${metadata}\n━━━━━━━━━━━━━━━━━━━━`;
  try { await bot.api.sendMessage(config.auditLogChannel, text, { parse_mode: "HTML" }); }
  catch (error) { console.error("[audit-channel] failed:", error); }
}
