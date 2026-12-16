import { describe, expect, it } from "vitest";
import { ReceiptService } from "../../src/services/receipt.js";

describe("receipt image generator", () => {
  it("renders a self-contained SVG receipt with transaction information", async () => {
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
    const svg = buffer.toString("utf8");
    expect(svg).toContain("<svg");
    expect(svg).toContain("ORD-2026-001");
    expect(svg).toContain("Netflix Premium UHD");
    expect(svg).toContain("Rp 25.000");
    expect(svg).toContain("Pelanggan Uji Coba");
    expect(svg).toContain("@example_bot");
    expect(svg).toContain('height="771"');
    expect(svg).toContain('y="748"');
  });

  it("escapes untrusted text before placing it in SVG markup", async () => {
    const buffer = await ReceiptService.generateReceiptBuffer({
      orderId: '<script>alert("x")</script>',
      product: "Product <b>unsafe</b>",
      date: "now",
      totalIdr: 1,
    });
    const svg = buffer.toString("utf8");
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&lt;script&gt;");
    expect(svg).toContain("Product &lt;b&gt;unsafe&lt;/b&gt;");
  });
});
