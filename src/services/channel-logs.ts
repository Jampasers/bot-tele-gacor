import { Api, InlineKeyboard } from "grammy";
import { loadConfig } from "../config/env.js";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatPrice(amount: number): string {
  return new Intl.NumberFormat("id-ID", {
    style: "currency",
    currency: "IDR",
    maximumFractionDigits: 0,
  }).format(amount);
}

function formatUser(user: { telegramId: string; firstName?: string; username?: string }): string {
  const name = escapeHtml(user.firstName?.trim() || "User");
  const username = user.username ? ` (@${escapeHtml(user.username)})` : "";
  return `<b>${name}</b>${username} (<code>${escapeHtml(user.telegramId)}</code>)`;
}

export interface ForceSubResult {
  isMember: boolean;
  channelName: string;
  channelLink: string;
  channelId: string;
  error?: string;
}

export async function checkForceSub(api: Api, userId: number | string): Promise<ForceSubResult> {
  const config = loadConfig();
  const channel = config.FORCE_SUB_CHANNEL?.trim() ?? "";
  const channelName = config.FORCE_SUB_NAME || "Channel Resmi";
  const channelLink =
    config.FORCE_SUB_LINK?.trim() ||
    (channel.startsWith("@") ? `https://t.me/${channel.slice(1)}` : "");

  if (!config.FORCE_SUB_ENABLED || !channel) {
    return { isMember: true, channelName, channelLink, channelId: channel };
  }

  try {
    const member = await api.getChatMember(channel, Number(userId));
    const isMember =
      member.status === "creator" ||
      member.status === "administrator" ||
      member.status === "member" ||
      (member.status === "restricted" && (member as { is_member?: boolean }).is_member !== false);

    return { isMember, channelName, channelLink, channelId: channel };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[force-sub] getChatMember failed:", message);
    return { isMember: false, channelName, channelLink, channelId: channel, error: message };
  }
}

export function buildForceSubPrompt(
  channelName: string,
  channelLink: string,
): { text: string; keyboard: InlineKeyboard } {
  const displayName = channelName || "Channel Resmi";
  const keyboard = new InlineKeyboard();
  if (channelLink) keyboard.url("📢 Gabung Channel", channelLink).row();
  keyboard.text("🔄 ✅ Saya Sudah Bergabung", "forcesub_check");

  return {
    text:
      `📢 <b>Wajib Bergabung ke Channel</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Untuk menggunakan bot, kamu wajib bergabung ke channel resmi terlebih dahulu.\n\n` +
      `👉 <b>${escapeHtml(displayName)}</b>\n\n` +
      `Setelah bergabung, klik <b>"Saya Sudah Bergabung"</b>.`,
    keyboard,
  };
}

export async function sendTestimonial(
  api: Api,
  data: {
    orderId: string;
    productName: string;
    quantity: number;
    total: number;
    buyer: { telegramId: string; firstName?: string; username?: string };
  },
): Promise<void> {
  const config = loadConfig();
  const channel = config.TESTIMONIAL_CHANNEL?.trim();
  if (!config.TESTIMONIAL_ENABLED || !channel) return;

  const text =
    `🛍️ <b>TRANSAKSI BERHASIL</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `👤 <b>Pembeli:</b> ${formatUser(data.buyer)}\n` +
    `📦 <b>Produk:</b> ${escapeHtml(data.productName)}\n` +
    `🔢 <b>Jumlah:</b> ${data.quantity} item\n` +
    `💰 <b>Total:</b> <b>${formatPrice(data.total)}</b>\n` +
    `🧾 <b>Order:</b> <code>${escapeHtml(data.orderId)}</code>\n` +
    `⚡ <b>Status:</b> ✅ Berhasil\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `<i>Terima kasih sudah berbelanja! ❤️</i>`;

  try {
    await api.sendMessage(channel, text, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  } catch (error) {
    console.error("[testimonial] failed:", error);
  }
}

export async function sendAuditChannelLog(
  api: Api,
  input: {
    actorId: string;
    action: string;
    resource: string;
    resourceId: string;
    metadata?: Record<string, string | number | boolean>;
  },
): Promise<void> {
  const config = loadConfig();
  const channel = (config.LOG_CHANNEL?.trim() || config.AUDIT_LOG_CHANNEL?.trim());
  if ((!config.LOG_CHANNEL_ENABLED && !config.AUDIT_LOG_CHANNEL_ENABLED) || !channel) return;

  const metadata = input.metadata
    ? Object.entries(input.metadata)
        .map(([key, value]) => `\n• <b>${escapeHtml(key)}:</b> <code>${escapeHtml(String(value))}</code>`)
        .join("")
    : "";

  const text =
    `🛡️ <b>[AUDIT ADMIN]</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `👮 <b>Admin ID:</b> <code>${escapeHtml(input.actorId)}</code>\n` +
    `⚙️ <b>Action:</b> <code>${escapeHtml(input.action)}</code>\n` +
    `📦 <b>Resource:</b> <code>${escapeHtml(input.resource)}</code>\n` +
    `🆔 <b>Resource ID:</b> <code>${escapeHtml(input.resourceId)}</code>` +
    metadata +
    `\n━━━━━━━━━━━━━━━━━━━━`;

  try {
    await api.sendMessage(channel, text, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  } catch (error) {
    console.error("[audit-channel] failed:", error);
  }
}
