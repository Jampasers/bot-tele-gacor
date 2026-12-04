import { InlineKeyboard } from "grammy";

export function mainKeyboard(isAdmin = false): InlineKeyboard {
  const keyboard = new InlineKeyboard()
    .text("👤 Info User", "info-user")
    .text("🛍️ Catalog", "catalog")
    .row()
    .text("💳 Topup", "topup")
    .text("👥 Afiliasi", "affiliate")
    .row()
    .text("❓ Help", "help")
    .row()
    .text("🖥️ VPS Installer", "vps:catalog");

  if (isAdmin) keyboard.row().text("⚙️ Admin Panel", "admin-panel");
  return keyboard;
}
