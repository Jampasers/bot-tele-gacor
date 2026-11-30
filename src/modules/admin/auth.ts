import type { Context, NextFunction } from "grammy";
import { loadConfig } from "../../config/env.js";
import { AuditLogModel } from "../../database/models/index.js";

const admins = loadConfig().adminTelegramIds;

export async function adminOnly(ctx: Context, next: NextFunction): Promise<void> {
  if (!ctx.from || !admins.has(String(ctx.from.id))) {
    await ctx.reply("Akses ditolak.");
    return;
  }
  await next();
}

export async function writeAdminAudit(input: { actorId: string; action: string; resource: string; resourceId: string; metadata?: Record<string, string | number | boolean> }): Promise<void> {
  await AuditLogModel.create({ ...input, metadata: input.metadata ?? {} });
}
