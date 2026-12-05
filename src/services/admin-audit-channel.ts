import { loadConfig } from "../config/env.js";

export async function sendAdminAuditLog(input: {
  actorId: string;
  action: string;
  resource: string;
  resourceId: string;
  metadata?: Record<string, string | number | boolean>;
}): Promise<void> {
  const config = loadConfig();
  if (!config.AUDIT_LOG_CHANNEL_ENABLED || !config.AUDIT_LOG_CHANNEL) return;

  const metadata = input.metadata && Object.keys(input.metadata).length
    ? "\n📋 <b>Detail:</b> <code>" + escapeHtml(JSON.stringify(input.metadata)) + "</code>"
    : "";

  const text =
    "🛡️ <b>[AUDIT ADMIN]</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━\n" +
    "👮 <b>Admin ID:</b> <code>" + escapeHtml(input.actorId) + "</code>\n" +
    "⚙️ <b>Aksi:</b> <code>" + escapeHtml(input.action) + "</code>\n" +
    "📦 <b>Resource:</b> <code>" + escapeHtml(input.resource) + "</code>\n" +
    "🆔 <b>Resource ID:</b> <code>" + escapeHtml(input.resourceId) + "</code>" +
    metadata + "\n" +
    "━━━━━━━━━━━━━━━━━━━━";

  try {
    const token = config.BOT_TOKEN;
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: config.AUDIT_LOG_CHANNEL, text, parse_mode: "HTML" }),
    });
  } catch (error) {
    console.error("[audit-channel] failed:", error);
  }
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
