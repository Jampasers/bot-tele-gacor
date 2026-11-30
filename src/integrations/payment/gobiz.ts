import QRCode from "qrcode";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Settlement } from "../../modules/payments/settlement.js";

export interface PaymentInvoice {
  amount: number;
  expiresAt: Date;
  imageDataUri: string;
  reference: string;
}

export interface PaymentGateway {
  createInvoice(input: { amount: number; reference: string }): Promise<PaymentInvoice>;
  getPaymentStatus(input: { amount: number; createdAt: Date; expiresAt: Date; merchantId: string }): Promise<Settlement | null>;
  verifyWebhookSignature(input: { body: string; signature: string }): boolean;
  cancelInvoice(reference: string): Promise<void>;
}

const transactionSchema = z.object({
  transaction_id: z.string().optional(),
  transactionId: z.string().optional(),
  id: z.string().optional(),
  merchant_id: z.string().optional(),
  merchantId: z.string().optional(),
  amount: z.union([z.number(), z.string()]).optional(),
  gross_amount: z.union([z.number(), z.string()]).optional(),
  payment_type: z.string().optional(),
  paymentType: z.string().optional(),
  status: z.string().optional(),
  paid_at: z.union([z.number(), z.string()]).optional(),
  paidAt: z.union([z.number(), z.string()]).optional(),
  settlement_time: z.union([z.number(), z.string()]).optional(),
  settlementTime: z.union([z.number(), z.string()]).optional(),
  transaction_time: z.union([z.number(), z.string()]).optional(),
  transactionTime: z.union([z.number(), z.string()]).optional(),
}).passthrough();

export class GoBizGateway implements PaymentGateway {
  constructor(private readonly config: {
    merchantId: string;
    staticPayload: string;
    accessToken: () => Promise<string>;
    webhookSecret?: string;
    endpoint?: string;
    fetchImpl?: typeof fetch;
  }) {}

  async createInvoice(input: { amount: number; reference: string }): Promise<PaymentInvoice> {
    if (!Number.isSafeInteger(input.amount) || input.amount < 1) throw new Error("Invalid invoice amount");
    const payload = dynamicPayload(this.config.staticPayload, input.amount);
    return {
      amount: input.amount,
      reference: input.reference,
      expiresAt: new Date(Date.now() + 15 * 60_000),
      imageDataUri: await QRCode.toDataURL(payload, { errorCorrectionLevel: "M", margin: 2, width: 512 }),
    };
  }

  async getPaymentStatus(input: { amount: number; createdAt: Date; expiresAt: Date; merchantId: string }): Promise<Settlement | null> {
    if (input.merchantId !== this.config.merchantId) throw new Error("Payment merchant mismatch");
    const fetchImpl = this.config.fetchImpl ?? fetch;
    const url = new URL(this.config.endpoint ?? "https://api.gojekapi.com/merchant-analytics/v2/merchants/transactions");
    url.search = new URLSearchParams({
      end_time: new Date(Math.min(Date.now(), input.expiresAt.getTime())).toISOString(),
      from: "0",
      merchant_ids: this.config.merchantId,
      payment_types: "QRIS",
      size: "100",
      start_time: input.createdAt.toISOString(),
      statuses: "SETTLEMENT",
    }).toString();
    const response = await fetchImpl(url, {
      headers: { Accept: "application/json", Authorization: `Bearer ${await this.config.accessToken()}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`GoBiz settlement request failed (${response.status})`);
    const body: unknown = await response.json();
    const items = settlementRecords(body);
    for (const raw of items) {
      const parsed = transactionSchema.safeParse(raw);
      if (!parsed.success) continue;
      const row = parsed.data;
      const transactionId = row.transaction_id ?? row.transactionId ?? row.id;
      const merchantId = row.merchant_id ?? row.merchantId;
      const amount = integerAmount(row.amount ?? row.gross_amount);
      const status = row.status;
      const paidAt = timestamp(row.paid_at ?? row.paidAt ?? row.settlement_time ?? row.settlementTime ?? row.transaction_time ?? row.transactionTime);
      const paymentType = row.payment_type ?? row.paymentType;
      if (transactionId && merchantId === input.merchantId && amount === input.amount && status === "SETTLEMENT" && paymentType === "QRIS" && paidAt !== null && paidAt >= input.createdAt.getTime() && paidAt <= input.expiresAt.getTime()) {
        return { transactionId, merchantId, amount, status, paidAt };
      }
    }
    return null;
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

function settlementRecords(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return [];
  const root = body as Record<string, unknown>;
  if (Array.isArray(root.data)) return root.data;
  if (typeof root.data === "object" && root.data !== null && !Array.isArray(root.data)) {
    const data = root.data as Record<string, unknown>;
    if (Array.isArray(data.transactions)) return data.transactions;
    if (Array.isArray(data.items)) return data.items;
  }
  if (Array.isArray(root.transactions)) return root.transactions;
  return Array.isArray(root.items) ? root.items : [];
}

function integerAmount(value: number | string | undefined): number | null {
  if (value === undefined) return null;
  const amount = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

function timestamp(value: number | string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function dynamicPayload(staticPayload: string, amount: number): string {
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
