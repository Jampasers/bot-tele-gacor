import { InlineKeyboard } from "grammy";

export function mainKeyboard(isAdmin = false): InlineKeyboard {
  const keyboard = new InlineKeyboard()
    .text("Beli Produk", "shop").text("Pesanan Saya", "orders").row()
    .text("Cek Transaksi", "check").text("Bantuan", "help").row()
    .text("🖥️ VPS Installer", "vps:catalog").row()
    .text("Hubungi Admin", "admin-contact");

  if (isAdmin) keyboard.row().text("⚙️ Admin Panel", "admin-panel");
  return keyboard;
}
