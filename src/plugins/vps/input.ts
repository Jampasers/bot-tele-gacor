import type { AdminContext } from "../../modules/admin/panel.js";
import { doTokenVault } from "../../vps/doTokenVault.js";

export function clearVpsSession(ctx: AdminContext): void {
  if (ctx.from) {
    doTokenVault.delete(String(ctx.from.id), "draft");
  }
  ctx.session.vpsAction = undefined;
  ctx.session.vpsImageId = undefined;
  ctx.session.vpsHost = undefined;
  ctx.session.vpsPort = undefined;
  ctx.session.vpsUsername = undefined;
  ctx.session.vpsAuthMethod = undefined;
  ctx.session.vpsPassword = undefined;
  ctx.session.vpsPrivateKey = undefined;
  ctx.session.vpsPassphrase = undefined;
  ctx.session.vpsInstallChrome = undefined;
  ctx.session.vpsOrderId = undefined;
  ctx.session.vpsProvisionMode = undefined;
  ctx.session.vpsDoOsFamily = undefined;
  ctx.session.vpsDoAccountId = undefined;
  ctx.session.vpsDoRegion = undefined;
  ctx.session.vpsDoRegionName = undefined;
  ctx.session.vpsDoImageSlug = undefined;
  ctx.session.vpsDoImageName = undefined;
  ctx.session.vpsDoSize = undefined;
  ctx.session.vpsDoSizeLabel = undefined;
  ctx.session.vpsDoRegionsCache = undefined;
  ctx.session.vpsDoImagesCache = undefined;
  ctx.session.vpsDoSizesCache = undefined;
  ctx.session.vpsDoRetryOrderId = undefined;
}
