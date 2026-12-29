import type { Bot } from "grammy";
import { adminOnly, writeAdminAudit } from "./auth.js";
import { openAdminPanel, type AdminContext } from "./panel.js";

export function registerAdminCommands(bot: Bot<AdminContext>): void {
  // Keep only entry/help commands. CRUD and operational management live in the panel.
  bot.command("admin", adminOnly, async (ctx) => {
    if (!ctx.from) return;
    await writeAdminAudit({
      actorId: String(ctx.from.id),
      action: "ADMIN_PANEL_VIEW",
      resource: "admin",
      resourceId: String(ctx.from.id),
    });
    await openAdminPanel(ctx);
  });

  bot.command("adminhelp", adminOnly, async (ctx) => {
    await ctx.reply(
      [
        "🛠️ <b>ADMIN PANEL</b>",
        "━━━━━━━━━━━━━━━━━━━━",
        "",
        "Semua management utama sekarang dilakukan dari panel.",
        "",
        "📦 <b>Products</b>",
        "• Create / Read / Update / Disable / Restore",
        "• Add / Remove / Clear stock",
        "• Search + pagination",
        "",
        "🧾 <b>Transactions</b>",
        "• List + pagination",
        "• Search order + detail",
        "",
        "👥 <b>Users</b>",
        "• List + pagination",
        "",
        "📢 <b>Broadcast</b>",
        "• Kirim teks/media ke semua user terdaftar via panel atau <code>/broadcast</code>",
        "",
        "📋 <b>Audit Log</b>",
        "• List + pagination",
        "",
        "Gunakan <code>/admin</code> atau <code>/panel</code>.",
      ].join("\n"),
      { parse_mode: "HTML" },
    );
  });
}
