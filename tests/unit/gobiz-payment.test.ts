import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import QRCode from "qrcode";
import { describe, expect, it } from "vitest";
import { GobizAuthService } from "../../src/integrations/payment/gobiz-auth.js";
import { GoBizGateway, dynamicPayload } from "../../src/integrations/payment/gobiz.js";
import { readQrCodeImage } from "../../src/integrations/payment/qr-reader.js";
import { resolvePaymentSettingsFromSources } from "../../src/modules/payments/settings.js";
import { parseTopupAmount } from "../../src/plugins/topup/index.js";
import { encryptSecret } from "../../src/vps/crypto.js";

const SAMPLE_STATIC_QRIS =
  "00020101021126570011ID.DANA.WWW011893600915300000000002090000000000303UMI5204549953033605802ID5910TEST STORE6007JAKARTA6105123456304ABCD";

describe("GoBiz payment integration", () => {
  it("decodes static QRIS payload from a PNG image and builds a dynamic invoice", async () => {
    const pngBuffer = await QRCode.toBuffer(SAMPLE_STATIC_QRIS, { width: 320, margin: 2 });
    const decoded = await readQrCodeImage(pngBuffer);
    expect(decoded).toBe(SAMPLE_STATIC_QRIS);

    const dir = mkdtempSync(join(tmpdir(), "qris-test-"));
    try {
      const imagePath = join(dir, "qris.png");
      writeFileSync(imagePath, pngBuffer);
      const gateway = new GoBizGateway({
        merchantId: "M123",
        qrisImagePath: imagePath,
        accessToken: async () => "tok-1",
      });
      const invoice = await gateway.createInvoice({ amount: 25_123, reference: "TOPUP-TEST1" });
      expect(invoice.amount).toBe(25_123);
      expect(invoice.payload).toBe(dynamicPayload(SAMPLE_STATIC_QRIS, 25_123));
      expect(invoice.payload).toContain("540525123");
      expect(invoice.imageDataUri.startsWith("data:image/png;base64,")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("logs in via GobizAuthService, refreshes token on 401, and normalizes minor-unit gross_amount", async () => {
    let loginCalls = 0;
    let txCalls = 0;
    const now = Date.now();

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/goid/token")) {
        loginCalls += 1;
        return new Response(JSON.stringify({ access_token: `token-${loginCalls}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      txCalls += 1;
      const auth = new Headers(init?.headers).get("Authorization");
      if (auth === "Bearer token-1") {
        return new Response("unauthorized", { status: 401 });
      }
      return new Response(
        JSON.stringify({
          total: 1,
          data: [
            {
              transaction_id: "tx-999",
              merchant_id: "M123",
              gross_amount: 1500500, // minor units -> Rp15.005
              payment_type: "QRIS",
              status: "SETTLEMENT",
              paid_at: now,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const gateway = new GoBizGateway({
      merchantId: "M123",
      staticPayload: SAMPLE_STATIC_QRIS,
      email: "merchant@example.com",
      password: "secret",
      fetchImpl: mockFetch,
    });

    const settlement = await gateway.getPaymentStatus({
      merchantId: "M123",
      amount: 15_005,
      createdAt: new Date(now - 60_000),
      expiresAt: new Date(now + 60_000),
    });

    expect(loginCalls).toBe(2);
    expect(txCalls).toBe(2);
    expect(settlement).toEqual({
      transactionId: "tx-999",
      merchantId: "M123",
      amount: 15_005,
      status: "SETTLEMENT",
      paidAt: now,
    });
  });

  it("caches access token in GobizAuthService until refreshAccessToken is called", async () => {
    let calls = 0;
    const auth = new GobizAuthService({
      email: "merchant@example.com",
      password: "secret",
      fetchImpl: async () => {
        calls += 1;
        return new Response(JSON.stringify({ access_token: `tok-${calls}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    expect(await auth.getAccessToken()).toBe("tok-1");
    expect(await auth.getAccessToken()).toBe("tok-1");
    expect(calls).toBe(1);
    expect(await auth.refreshAccessToken()).toBe("tok-2");
    expect(calls).toBe(2);
  });

  it("validates topup amount input cleanly", () => {
    expect(parseTopupAmount("10000")).toBe(10_000);
    expect(parseTopupAmount("Rp 50.000")).toBe(50_000);
    expect(parseTopupAmount("999")).toBeNull();
    expect(parseTopupAmount("abc")).toBeNull();
  });

  it("prefers Admin Panel payment settings over .env fallback and decrypts secrets", () => {
    const savedEnv = {
      BOT_TOKEN: process.env.BOT_TOKEN,
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE_NAME: process.env.MONGODB_DATABASE_NAME,
      REDIS_URL: process.env.REDIS_URL,
      VPS_CREDENTIAL_SECRET: process.env.VPS_CREDENTIAL_SECRET,
    };
    process.env.BOT_TOKEN = "test-bot-token";
    process.env.MONGODB_URI = "mongodb://localhost:27017";
    process.env.MONGODB_DATABASE_NAME = "testdb";
    process.env.REDIS_URL = "redis://localhost:6379";
    process.env.VPS_CREDENTIAL_SECRET = "test-credential-secret-32-chars!!";
    try {
      const envFallback = {
        GOPAY_MERCHANT_ID: "ENV-M1",
        GOJEK_EMAIL: "env@example.com",
        GOJEK_PASSWORD: "env-password",
        GOPAY_ACCESS_TOKEN: undefined,
        QRIS_STATIC_PAYLOAD: undefined,
        QRIS_IMAGE_PATH: "./qris.png",
        PAYMENT_EXPIRY_MINUTES: 15,
      };

      const fromEnv = resolvePaymentSettingsFromSources(null, envFallback);
      expect(fromEnv.merchantId).toBe("ENV-M1");
      expect(fromEnv.gobizEmail).toBe("env@example.com");
      expect(fromEnv.gobizPassword).toBe("env-password");
      expect(fromEnv.qrisImagePath).toBe("./qris.png");
      expect(fromEnv.sources).toEqual({
        merchantId: "env",
        auth: "env_login",
        qris: "env_image",
        expiry: "env",
      });

      const fromPanel = resolvePaymentSettingsFromSources(
        {
          paymentMerchantId: "PANEL-M9",
          paymentGobizEmail: "panel@example.com",
          paymentGobizPasswordEncrypted: encryptSecret("panel-secret"),
          paymentQrisStaticPayload: SAMPLE_STATIC_QRIS,
          paymentExpiryMinutes: 20,
          paymentConfigVersion: 4,
        },
        envFallback,
      );
      expect(fromPanel.merchantId).toBe("PANEL-M9");
      expect(fromPanel.gobizEmail).toBe("panel@example.com");
      expect(fromPanel.gobizPassword).toBe("panel-secret");
      expect(fromPanel.qrisStaticPayload).toBe(SAMPLE_STATIC_QRIS);
      expect(fromPanel.qrisImagePath).toBe("");
      expect(fromPanel.expiryMinutes).toBe(20);
      expect(fromPanel.version).toBe(4);
      expect(fromPanel.sources).toEqual({
        merchantId: "panel",
        auth: "panel_login",
        qris: "panel",
        expiry: "panel",
      });
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
