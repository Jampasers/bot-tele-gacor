import QRCode from "qrcode";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { AppConfig } from "../../config/env.js";
import type { Settlement } from "../../modules/payments/settlement.js";
import { GobizAuthService } from "./gobiz-auth.js";
import { readQrCodeImage } from "./qr-reader.js";

export interface PaymentInvoice {
  amount: number;
  expiresAt: Date;
  imageDataUri: string;
  payload: string;
  reference: string;
}

export interface PaymentGateway {
  createInvoice(input: { amount: number; reference: string }): Promise<PaymentInvoice>;
  getPaymentStatus(input: { amount: number; createdAt: Date; expiresAt: Date; merchantId: string }): Promise<Settlement | null>;
  verifyWebhookSignature(input: { body: string; signature: string }): boolean;
  cancelInvoice(reference: string): Promise<void>;
}

export interface GoBizGatewayConfig {
  merchantId: string;
  staticPayload?: string;
  qrisImagePath?: string;
  accessToken?: () => Promise<string>;
  refreshAccessToken?: () => Promise<string>;
  email?: string;
  password?: string;
  expiryMinutes?: number;
  pageSize?: number;
  webhookSecret?: string;
  endpoint?: string;
  fetchImpl?: typeof fetch;
}

export class GoBizGateway implements PaymentGateway {
  private cachedStaticPayload: string | null;
  private readonly expiryMinutes: number;
  private readonly pageSize: number;
  private readonly authService?: GobizAuthService;

  constructor(private readonly config: GoBizGatewayConfig) {
    this.cachedStaticPayload = config.staticPayload?.trim() || null;
    this.expiryMinutes = config.expiryMinutes ?? 15;
    this.pageSize = config.pageSize ?? 20;
    if (config.email && config.password) {
      this.authService = new GobizAuthService({
        email: config.email,
        password: config.password,
        fetchImpl: config.fetchImpl,
      });
    }
  }

  private async resolveStaticPayload(): Promise<string> {
    if (this.cachedStaticPayload) return this.cachedStaticPayload;
    if (this.config.qrisImagePath) {
      const decoded = (await readQrCodeImage(this.config.qrisImagePath)).trim();
      if (!decoded) throw new Error("QRIS static payload dari gambar kosong.");
      this.cachedStaticPayload = decoded;
      return decoded;
    }
    throw new Error("QRIS belum dikonfigurasi. Isi QRIS_STATIC_PAYLOAD atau QRIS_IMAGE_PATH.");
  }

  private async getToken(refresh = false): Promise<string> {
    if (this.authService) {
      return refresh ? this.authService.refreshAccessToken() : this.authService.getAccessToken();
    }
    if (refresh && this.config.refreshAccessToken) {
      const token = (await this.config.refreshAccessToken()).trim();
      if (token) return token;
    }
    if (this.config.accessToken) {
      const token = (await this.config.accessToken()).trim();
      if (token) return token;
    }
    throw new Error("GoPay Merchant / GoBiz token belum dikonfigurasi. Isi GOJEK_EMAIL & GOJEK_PASSWORD atau GOPAY_ACCESS_TOKEN.");
  }

  async createInvoice(input: { amount: number; reference: string }): Promise<PaymentInvoice> {
    if (!Number.isSafeInteger(input.amount) || input.amount < 1) throw new Error("Invalid invoice amount");
    const staticPayload = await this.resolveStaticPayload();
    const payload = dynamicPayload(staticPayload, input.amount);
    return {
      amount: input.amount,
      reference: input.reference,
      payload,
      expiresAt: new Date(Date.now() + this.expiryMinutes * 60_000),
      imageDataUri: await QRCode.toDataURL(payload, { errorCorrectionLevel: "M", margin: 2, width: 512 }),
    };
  }

  async getPaymentStatus(input: { amount: number; createdAt: Date; expiresAt: Date; merchantId: string }): Promise<Settlement | null> {
    if (input.merchantId !== this.config.merchantId) throw new Error("Payment merchant mismatch");
    const endTime = new Date(Math.min(Date.now(), input.expiresAt.getTime()));
    if (endTime.getTime() < input.createdAt.getTime()) return null;

    for (let from = 0; ; from += this.pageSize) {
      const page = await this.fetchSettlementPage(input.createdAt, endTime, from, false);
      for (const tx of page.transactions) {
        if (
          tx.merchantId === input.merchantId &&
          tx.amount === input.amount &&
          tx.status === "SETTLEMENT" &&
          tx.paymentType === "QRIS" &&
          tx.paidAt >= input.createdAt.getTime() &&
          tx.paidAt <= input.expiresAt.getTime()
        ) {
          return {
            transactionId: tx.transactionId,
            merchantId: tx.merchantId,
            amount: tx.amount,
            status: tx.status,
            paidAt: tx.paidAt,
          };
        }
      }
      if (
        page.transactions.length < this.pageSize ||
        (page.total !== null && from + page.transactions.length >= page.total)
      ) {
        return null;
      }
    }
  }

  private async fetchSettlementPage(
    startTime: Date,
    endTime: Date,
    from: number,
    refreshed: boolean,
  ): Promise<{ total: number | null; transactions: NormalizedTransaction[] }> {
    const fetchImpl = this.config.fetchImpl ?? fetch;
    const token = await this.getToken(refreshed);
    const url = new URL(this.config.endpoint ?? "https://api.gojekapi.com/merchant-analytics/v2/merchants/transactions");
    url.search = new URLSearchParams({
      end_time: endTime.toISOString(),
      from: String(from),
      merchant_ids: this.config.merchantId,
      payment_types: "QRIS",
      size: String(this.pageSize),
      start_time: startTime.toISOString(),
      statuses: "SETTLEMENT",
    }).toString();

    const response = await fetchImpl(url, {
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });

    if ((response.status === 401 || response.status === 403) && !refreshed && (this.authService || this.config.refreshAccessToken)) {
      return this.fetchSettlementPage(startTime, endTime, from, true);
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error("GoPay Merchant API unauthorized.");
    }
    if (response.status === 429) {
      throw new Error("GoPay Merchant API rate limited.");
    }
    if (!response.ok) {
      throw new Error(`GoBiz settlement request failed (${response.status})`);
    }

    const body: unknown = await response.json();
    const total = readTotal(body);
    const transactions = settlementRecords(body)
      .map(normalizeTransaction)
      .filter((tx): tx is NormalizedTransaction => tx !== null);
    return { total, transactions };
  }

  verifyWebhookSignature(input: { body: string; signature: string }): boolean {
    const secret = this.config.webhookSecret;
    if (!secret) return false;
    const expected = createHmac("sha256", secret).update(input.body).digest();
    const provided = Buffer.from(input.signature, "hex");
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  async cancelInvoice(reference: string): Promise<void> {
    if (!reference.trim()) throw new Error("Invoice reference is required");
    throw new Error("GoBiz static QRIS has no remote invoice cancellation operation");
  }
}

export function createGoBizGatewayFromConfig(config: AppConfig): GoBizGateway {
  return new GoBizGateway({
    merchantId: config.GOPAY_MERCHANT_ID,
    staticPayload: config.QRIS_STATIC_PAYLOAD,
    qrisImagePath: config.QRIS_IMAGE_PATH,
    email: config.GOJEK_EMAIL,
    password: config.GOJEK_PASSWORD,
    ...(config.GOPAY_ACCESS_TOKEN ? { accessToken: async () => config.GOPAY_ACCESS_TOKEN ?? "" } : {}),
    expiryMinutes: config.PAYMENT_EXPIRY_MINUTES,
  });
}

interface NormalizedTransaction {
  transactionId: string;
  merchantId: string;
  amount: number;
  status: string;
  paymentType: string;
  paidAt: number;
}

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function settlementRecords(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (!isRecord(body)) return [];
  if (Array.isArray(body.data)) return body.data;
  if (isRecord(body.data)) {
    if (Array.isArray(body.data.transactions)) return body.data.transactions;
    if (Array.isArray(body.data.items)) return body.data.items;
  }
  if (Array.isArray(body.transactions)) return body.transactions;
  return Array.isArray(body.items) ? body.items : [];
}

function readTotal(body: unknown): number | null {
  if (!isRecord(body)) return null;
  return typeof body.total === "number" && Number.isInteger(body.total) && body.total >= 0 ? body.total : null;
}

function stringValue(record: RecordValue, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

function amountValue(record: RecordValue, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    const amount = typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number.parseInt(value.replace(/[^\d]/g, ""), 10)
        : Number.NaN;
    if (Number.isInteger(amount) && amount > 0) return amount;
  }
  return null;
}

function minorAmount(record: RecordValue, keys: readonly string[]): number | null {
  const amount = amountValue(record, keys);
  return amount !== null && amount % 100 === 0 ? amount / 100 : null;
}

function timestampValue(record: RecordValue, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    const parsed = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeTransaction(raw: unknown): NormalizedTransaction | null {
  if (!isRecord(raw)) return null;
  const transactionId = stringValue(raw, ["transaction_id", "transactionId", "id", "payment_id", "paymentId"]);
  const merchantId = stringValue(raw, ["merchant_id", "merchantId"]);
  const paymentType = stringValue(raw, ["payment_type", "paymentType"]);
  const status = stringValue(raw, ["status", "transaction_status"]);
  const amount = minorAmount(raw, ["gross_amount", "grossAmount", "real_gross_amount", "realGrossAmount"])
    ?? amountValue(raw, ["amount", "total_amount", "totalAmount", "payment_amount", "paymentAmount"]);
  const paidAt = timestampValue(raw, ["paid_at", "paidAt", "settlement_time", "settlementTime", "transaction_time", "transactionTime", "created_at", "createdAt"]);
  if (!transactionId || !merchantId || !paymentType || !status || amount === null || paidAt === null) return null;
  return { transactionId, merchantId, amount, status, paymentType, paidAt };
}

export function dynamicPayload(staticPayload: string, amount: number): string {
  let source = staticPayload.trim();
  const crcIndex = source.lastIndexOf("6304");
  if (crcIndex >= 0) source = source.slice(0, crcIndex);
  source = source.replace("010211", "010212");
  let cursor = 0;
  let withoutAmount = "";
  while (cursor < source.length) {
    if (cursor + 4 > source.length) throw new Error("Malformed QRIS payload");
    const tag = source.slice(cursor, cursor + 2);
    const length = Number.parseInt(source.slice(cursor + 2, cursor + 4), 10);
    const end = cursor + 4 + length;
    if (!Number.isInteger(length) || end > source.length) throw new Error("Malformed QRIS payload");
    if (tag !== "54") withoutAmount += source.slice(cursor, end);
    cursor = end;
  }
  const countryIndex = withoutAmount.indexOf("5802");
  if (countryIndex < 0) throw new Error("QRIS payload has no country tag");
  const text = String(amount);
  const amountTag = `54${String(text.length).padStart(2, "0")}${text}`;
  const data = `${withoutAmount.slice(0, countryIndex)}${amountTag}${withoutAmount.slice(countryIndex)}6304`;
  let crc = 0xffff;
  for (const character of data) {
    crc ^= character.charCodeAt(0) << 8;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 0x8000) ? (crc << 1) ^ 0x1021 : crc << 1;
  }
  return `${data}${(crc & 0xffff).toString(16).toUpperCase().padStart(4, "0")}`;
}
