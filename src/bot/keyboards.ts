import { Keyboard } from "grammy";

export function mainKeyboard(isAdmin = false): Keyboard {
  const keyboard = new Keyboard()
    .text("👤 Info User")
    .text("🛍️ Catalog")
    .row()
    .text("💳 Topup")
    .text("👥 Afiliasi")
    .row()
    .text("❓ Help")
    .row()
    .text("🖥️ VPS Installer");

  if (isAdmin) keyboard.row().text("⚙️ Admin Panel");

  return keyboard.resized().persistent();
}
