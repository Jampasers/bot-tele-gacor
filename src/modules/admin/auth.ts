import type { Context, NextFunction } from "grammy";
import { loadConfig } from "../../config/env.js";
import { AuditLogModel } from "../../database/models/index.js";
import { sendAdminAuditLog } from "../../services/admin-audit-channel.js";

const admins = loadConfig().adminTelegramIds;

export async function adminOnly(ctx: Context, next: NextFunction): Promise<void> {
  if (!ctx.from || !admins.has(String(ctx.from.id))) {
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({ text: "Akses admin diperlukan.", show_alert: true }).catch(() => undefined);
    } else {
      await ctx.reply("⛔ Akses ditolak. Command ini khusus admin.");
    }
    return;
  }
  await next();
}

export async function writeAdminAudit(input: {
  actorId: string;
  action: string;
  resource: string;
  resourceId: string;
  metadata?: Record<string, string | number | boolean>;
}): Promise<void> {
  const metadata = input.metadata ?? {};\n  await AuditLogModel.create({ ...input, metadata });\n  void sendAdminAuditLog({ ...input, metadata }).catch((error) => {\n    console.error("[audit-channel]", error);\n  });
}
