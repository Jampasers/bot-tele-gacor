export interface ReceiptData {
  orderId: string;
  method?: string;
  product: string;
  category?: string;
  date: string;
  totalIdr: string | number;
  totalUsd?: string;
  status?: string;
  buyerName?: string;
  brandTitle?: string;
}

function escapeXml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function formatPrice(amount: string | number): string {
  const numeric = typeof amount === "number" ? amount : Number(String(amount).replace(/[^0-9.-]/g, ""));
  if (!Number.isFinite(numeric)) return String(amount);
  return new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 }).format(numeric);
}

function svgText(
  x: number,
  y: number,
  value: unknown,
  options: { size?: number; color?: string; weight?: number; anchor?: string; maxWidth?: number } = {},
): string {
  const size = options.size ?? 14;
  const color = options.color ?? "#172033";
  const weight = options.weight ?? 600;
  const anchor = options.anchor ?? "start";
  const width = options.maxWidth ? ' textLength="' + options.maxWidth + '" lengthAdjust="spacingAndGlyphs"' : "";
  return '<text x="' + x + '" y="' + y + '" fill="' + color + '" font-family="Inter,Arial,sans-serif" font-size="' + size + '" font-weight="' + weight + '" text-anchor="' + anchor + '"' + width + '>' + escapeXml(value) + '</text>';
}

export class ReceiptService {
  static async generateReceiptBuffer(data: ReceiptData): Promise<Buffer> {
    const product = data.product;
    const amount = "Rp " + formatPrice(data.totalIdr);
    const brand = data.brandTitle || "⚡ Official Store";
    const status = data.status || "PAID";
    const rows: Array<[string, string]> = [
      ["ORDER ID", data.orderId],
      ["PEMBELI", data.buyerName || "Pelanggan"],
      ["METODE PEMBAYARAN", data.method || "Saldo / QRIS"],
      ...(data.category ? [["KATEGORI", data.category] as [string, string]] : []),
      ["WAKTU TRANSAKSI", data.date],
    ];
    const rowMarkup = rows.map(([label, value], index) => {
      const y = 382 + index * 48;
      const separator = index ? '<path d="M64 ' + (y - 25) + ' H656" stroke="#edf1f7"/>' : "";
      return '<g>' + separator +
        svgText(78, y, label, { size: 11, color: "#94a3b8", weight: 700 }) +
        svgText(642, y, value, { size: 12, color: "#172033", weight: 700, anchor: "end", maxWidth: 390 }) +
        '</g>';
    }).join("");
    const usd = data.totalUsd ? svgText(82, 270, "($" + data.totalUsd + " USD)", { size: 11, color: "#94a3b8", weight: 600 }) : "";
    const detailsHeight = rows.length * 48 + 12;
    const productY = 382 + rows.length * 48 + 10;
    const receiptHeight = Math.max(760, productY + 139);
    const footerY = productY + 116;
    const svg =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<svg xmlns="http://www.w3.org/2000/svg" width="720" height="' + receiptHeight + '" viewBox="0 0 720 ' + receiptHeight + '">' +
      '<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#eff4fb"/><stop offset="1" stop-color="#f8fafc"/></linearGradient>' +
      '<linearGradient id="blue" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1769e0"/><stop offset="1" stop-color="#3b82f6"/></linearGradient></defs>' +
      '<rect width="720" height="' + receiptHeight + '" fill="url(#bg)"/>' +
      '<rect x="20" y="20" width="680" height="' + (receiptHeight - 40) + '" rx="28" fill="#fff" stroke="#e2e8f0"/>' +
      '<rect x="20" y="20" width="680" height="116" rx="28" fill="#fff"/>' +
      '<rect x="64" y="55" width="52" height="52" rx="15" fill="url(#blue)"/>' +
      svgText(90, 91, "D", { size: 28, color: "#fff", weight: 800, anchor: "middle" }) +
      svgText(136, 78, brand, { size: 19, color: "#0b1730", weight: 800, maxWidth: 370 }) +
      svgText(136, 101, "DIGITAL TRANSACTION RECEIPT", { size: 10, color: "#94a3b8", weight: 700 }) +
      '<rect x="536" y="62" width="122" height="30" rx="15" fill="#ecfdf5" stroke="#bbf7d0"/>' +
      '<circle cx="553" cy="77" r="4" fill="#10b981"/>' +
      svgText(568, 81, status, { size: 9, color: "#059669", weight: 800, maxWidth: 78 }) +
      '<path d="M20 136 H700" stroke="#eef2f7"/>' +
      '<rect x="58" y="164" width="604" height="132" rx="20" fill="#eff6ff" stroke="#dbeafe"/>' +
      svgText(82, 202, "TOTAL TRANSAKSI", { size: 11, color: "#64748b", weight: 800 }) +
      svgText(82, 249, amount, { size: 31, color: "#1769e0", weight: 800, maxWidth: 490 }) +
      usd +
      '<rect x="592" y="220" width="38" height="38" rx="12" fill="#fff" stroke="#bfdbfe"/>' +
      svgText(611, 246, "✓", { size: 22, color: "#2563eb", weight: 800, anchor: "middle" }) +
      svgText(64, 342, "DETAIL TRANSAKSI", { size: 12, color: "#0f172a", weight: 800 }) +
      '<rect x="58" y="356" width="604" height="' + detailsHeight + '" rx="16" fill="#fff" stroke="#e8edf4"/>' +
      rowMarkup +
      '<rect x="58" y="' + productY + '" width="604" height="90" rx="16" fill="#f8fafc" stroke="#e8edf4"/>' +
      svgText(82, productY + 34, "PRODUK / LAYANAN", { size: 10, color: "#94a3b8", weight: 800 }) +
      svgText(82, productY + 66, product, { size: 15, color: "#0f172a", weight: 800, maxWidth: 520 }) +
      svgText(360, footerY, "Terima kasih telah berbelanja bersama kami", { size: 11, color: "#94a3b8", weight: 600, anchor: "middle" }) +
      '</svg>';
    return Buffer.from(svg, "utf8");
  }
}
