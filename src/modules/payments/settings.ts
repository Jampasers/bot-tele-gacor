import { loadConfig, type AppConfig } from "../../config/env.js";
import { BotConfigModel } from "../../database/models/index.js";
import { GoBizGateway, type PaymentGateway, type PaymentInvoice } from "../../integrations/payment/gobiz.js";
import type { Settlement } from "./settlement.js";
import { decryptSecret } from "../../vps/crypto.js";

export interface ResolvedPaymentSettings {
  merchantId: string;
  gobizEmail: string;
  gobizPassword: string;
  accessToken: string;
  qrisStaticPayload: string;
  qrisImagePath: string;
  expiryMinutes: number;
  version: number;
  sources: {
    merchantId: "panel" | "env" | "unset";
    auth: "panel_login" | "panel_token" | "env_login" | "env_token" | "unset";
    qris: "panel" | "env_payload" | "env_image" | "unset";
    expiry: "panel" | "env";
  };
}

function safeDecrypt(encrypted?: string): string {
  if (!encrypted || !encrypted.trim()) return "";
  try {
    return decryptSecret(encrypted);
  } catch {
    return "";
  }
}

export function resolvePaymentSettingsFromSources(
  doc: {
    paymentMerchantId?: string;
    paymentGobizEmail?: string;
    paymentGobizPasswordEncrypted?: string;
    paymentAccessTokenEncrypted?: string;
    paymentQrisStaticPayload?: string;
    paymentExpiryMinutes?: number | null;
    paymentConfigVersion?: number;
  } | null,
  env: Pick<
    AppConfig,
    | "GOPAY_MERCHANT_ID"
    | "GOJEK_EMAIL"
    | "GOJEK_PASSWORD"
    | "GOPAY_ACCESS_TOKEN"
    | "QRIS_STATIC_PAYLOAD"
    | "QRIS_IMAGE_PATH"
    | "PAYMENT_EXPIRY_MINUTES"
  >,
): ResolvedPaymentSettings {
  const panelMerchant = doc?.paymentMerchantId?.trim() ?? "";
  const envMerchant = env.GOPAY_MERCHANT_ID?.trim() ?? "";
  const merchantId = panelMerchant || envMerchant;

  const panelEmail = doc?.paymentGobizEmail?.trim() ?? "";
  const panelPass = safeDecrypt(doc?.paymentGobizPasswordEncrypted);
  const panelToken = safeDecrypt(doc?.paymentAccessTokenEncrypted);
  const envEmail = env.GOJEK_EMAIL?.trim() ?? "";
  const envPass = env.GOJEK_PASSWORD?.trim() ?? "";
  const envToken = env.GOPAY_ACCESS_TOKEN?.trim() ?? "";

  let gobizEmail = "";
  let gobizPassword = "";
  let accessToken = "";
  let authSource: ResolvedPaymentSettings["sources"]["auth"] = "unset";

  if (panelEmail && panelPass) {
    gobizEmail = panelEmail;
    gobizPassword = panelPass;
    authSource = "panel_login";
  } else if (panelToken) {
    accessToken = panelToken;
    authSource = "panel_token";
  } else if (envEmail && envPass) {
    gobizEmail = envEmail;
    gobizPassword = envPass;
    authSource = "env_login";
  } else if (envToken) {
    accessToken = envToken;
    authSource = "env_token";
  }

  const panelQris = doc?.paymentQrisStaticPayload?.trim() ?? "";
  const envQrisPayload = env.QRIS_STATIC_PAYLOAD?.trim() ?? "";
  const envQrisImage = env.QRIS_IMAGE_PATH?.trim() ?? "";

  const qrisStaticPayload = panelQris || envQrisPayload;
  const qrisImagePath = panelQris || envQrisPayload ? "" : envQrisImage;
  const qrisSource: ResolvedPaymentSettings["sources"]["qris"] = panelQris
    ? "panel"
    : envQrisPayload
      ? "env_payload"
      : envQrisImage
        ? "env_image"
        : "unset";

  const panelExpiry = typeof doc?.paymentExpiryMinutes === "number" && Number.isSafeInteger(doc.paymentExpiryMinutes) && doc.paymentExpiryMinutes >= 1 && doc.paymentExpiryMinutes <= 60
    ? doc.paymentExpiryMinutes
    : null;
  const expiryMinutes = panelExpiry ?? env.PAYMENT_EXPIRY_MINUTES;

  return {
    merchantId,
    gobizEmail,
    gobizPassword,
    accessToken,
    qrisStaticPayload,
    qrisImagePath,
    expiryMinutes,
    version: doc?.paymentConfigVersion ?? 1,
    sources: {
      merchantId: panelMerchant ? "panel" : envMerchant ? "env" : "unset",
      auth: authSource,
      qris: qrisSource,
      expiry: panelExpiry !== null ? "panel" : "env",
    },
  };
}

export async function loadPaymentSettings(): Promise<ResolvedPaymentSettings> {
  const env = loadConfig();
  const doc = await BotConfigModel.findOne()
    .select("+paymentGobizPasswordEncrypted +paymentAccessTokenEncrypted")
    .lean<{
      paymentMerchantId?: string;
      paymentGobizEmail?: string;
      paymentGobizPasswordEncrypted?: string;
      paymentAccessTokenEncrypted?: string;
      paymentQrisStaticPayload?: string;
      paymentExpiryMinutes?: number | null;
      paymentConfigVersion?: number;
    }>()
    .catch(() => null);
  return resolvePaymentSettingsFromSources(doc, env);
}

/**
 * Runtime-reloading PaymentGateway backed by BotConfig (Admin Panel) with .env fallback.
 * Automatically refreshes the underlying GoBizGateway whenever Admin Panel settings change.
 */
export class DynamicGoBizGateway implements PaymentGateway {
  private cachedSignature = "";
  private cachedGateway: GoBizGateway | null = null;
  private cachedMerchantId = "";
  private lastLoadedAt = 0;
  private readonly cacheTtlMs = 3_000;

  public invalidate(): void {
    this.cachedSignature = "";
    this.cachedGateway = null;
    this.lastLoadedAt = 0;
  }

  private async resolveGateway(): Promise<{ gateway: GoBizGateway; settings: ResolvedPaymentSettings }> {
    const now = Date.now();
    if (this.cachedGateway && now - this.lastLoadedAt < this.cacheTtlMs) {
      return {
        gateway: this.cachedGateway,
        settings: await loadPaymentSettings(),
      };
    }

    const settings = await loadPaymentSettings();
    const signature = [
      settings.version,
      settings.merchantId,
      settings.gobizEmail,
      Boolean(settings.gobizPassword),
      Boolean(settings.accessToken),
      settings.qrisStaticPayload.slice(0, 32),
      settings.qrisImagePath,
      settings.expiryMinutes,
    ].join("|");

    if (!this.cachedGateway || this.cachedSignature !== signature) {
      this.cachedGateway = new GoBizGateway({
        merchantId: settings.merchantId,
        staticPayload: settings.qrisStaticPayload || undefined,
        qrisImagePath: settings.qrisImagePath || undefined,
        email: settings.gobizEmail || undefined,
        password: settings.gobizPassword || undefined,
        ...(settings.accessToken ? { accessToken: async () => settings.accessToken } : {}),
        expiryMinutes: settings.expiryMinutes,
      });
      this.cachedSignature = signature;
      this.cachedMerchantId = settings.merchantId;
    }
    this.lastLoadedAt = now;
    return { gateway: this.cachedGateway, settings };
  }

  public async getActiveMerchantId(): Promise<string> {
    const settings = await loadPaymentSettings();
    if (!settings.merchantId) {
      throw new Error("GoPay Merchant ID belum diatur. Atur di Admin Panel -> Payment / QRIS atau .env.");
    }
    return settings.merchantId;
  }

  public async createInvoice(input: { amount: number; reference: string }): Promise<PaymentInvoice> {
    const { gateway } = await this.resolveGateway();
    return gateway.createInvoice(input);
  }

  public async getPaymentStatus(input: { amount: number; createdAt: Date; expiresAt: Date; merchantId: string }): Promise<Settlement | null> {
    const { gateway } = await this.resolveGateway();
    return gateway.getPaymentStatus(input);
  }

  public verifyWebhookSignature(input: { body: string; signature: string }): boolean {
    return this.cachedGateway?.verifyWebhookSignature(input) ?? false;
  }

  public async cancelInvoice(reference: string): Promise<void> {
    const { gateway } = await this.resolveGateway();
    return gateway.cancelInvoice(reference);
  }

  public async testConfiguration(): Promise<{ ok: boolean; lines: string[] }> {
    const lines: string[] = [];
    this.invalidate();
    const { gateway, settings } = await this.resolveGateway();
    let ok = true;

    if (!settings.merchantId) {
      ok = false;
      lines.push("❌ Merchant ID belum diatur");
    } else {
      lines.push("✅ Merchant ID: " + settings.merchantId);
    }

    try {
      await gateway.createInvoice({ amount: 1001, reference: "TEST-CHECK" });
      lines.push("✅ QRIS Statis: valid (berhasil generate QR dinamis)");
    } catch (error: unknown) {
      ok = false;
      lines.push("❌ QRIS Statis: " + (error instanceof Error ? error.message : String(error)));
    }

    if (!settings.merchantId) {
      lines.push("⏭️ Test API GoBiz dilewati (Merchant ID kosong)");
    } else {
      try {
        const now = Date.now();
        await gateway.getPaymentStatus({
          merchantId: settings.merchantId,
          amount: 1,
          createdAt: new Date(now - 60_000),
          expiresAt: new Date(now),
        });
        lines.push("✅ Koneksi GoBiz API: berhasil login & query mutasi");
      } catch (error: unknown) {
        ok = false;
        lines.push("❌ Koneksi GoBiz API: " + (error instanceof Error ? error.message : String(error)));
      }
    }

    return { ok, lines };
  }
}
