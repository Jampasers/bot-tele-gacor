import type { AdminContext } from "../../modules/admin/panel.js";

export function clearVpsSession(ctx: AdminContext): void {
  ctx.session.vpsAction = undefined;
  ctx.session.vpsImageId = undefined;
  ctx.session.vpsHost = undefined;
  ctx.session.vpsPort = undefined;
  ctx.session.vpsUsername = undefined;
  ctx.session.vpsAuthMethod = undefined;
  ctx.session.vpsPassword = undefined;
  ctx.session.vpsPrivateKey = undefined;
  ctx.session.vpsPassphrase = undefined;
  (ctx.session as AdminContext["session"] & { vpsInstallChrome?: boolean }).vpsInstallChrome = undefined;
  ctx.session.vpsOrderId = undefined;
}
