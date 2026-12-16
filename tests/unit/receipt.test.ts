import { afterAll, describe, expect, it } from "vitest";
import { ReceiptService } from "../../src/services/receipt.js";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

afterAll(async () => {
  await ReceiptService.shutdown();
});

describe("receipt image generator", () => {
  it("renders the reference receipt as a PNG image with transaction information", async () => {
    const buffer = await ReceiptService.generateReceiptBuffer({
      orderId: "ORD-2026-001",
      method: "QRIS OTOMATIS",
      product: "Netflix Premium UHD (1 Bulan)",
      category: "Streaming & Hiburan",
      date: "16 Des 2026 13.00 WIB",
      totalIdr: 25000,
      status: "PAID",
      buyerName: "Pelanggan Uji Coba (1234****)",
      brandTitle: "@example_bot",
    });

    expect(buffer.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    expect(buffer.length).toBeGreaterThan(10_000);
  }, 15_000);

  it("renders untrusted transaction fields as an image instead of executable markup", async () => {
    const buffer = await ReceiptService.generateReceiptBuffer({
      orderId: '<script>alert("x")</script>',
      product: "Product <b>unsafe</b>",
      date: "now",
      totalIdr: 1,
    });

    expect(buffer.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
  }, 15_000);
});
