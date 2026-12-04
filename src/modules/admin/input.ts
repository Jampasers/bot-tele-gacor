export type ProductDeliveryType = "CREDENTIAL" | "FILE" | "DYNAMIC_API" | "MANUAL_PREORDER";

export function parseProductInput(input: string): {
  price: number;
  name: string;
  category: string;
  description: string;
  fulfillmentType: "STOCK" | "CUSTOM";
  provider: string;
  deliveryType: ProductDeliveryType;
  deliveryMessage: string;
  fileId?: string;
  fileUrl?: string;
  webhookUrl?: string;
  apiHeader?: Record<string, string>;
  warrantyDuration: number;
  warrantyUnit: "HOURS" | "DAYS" | "WEEKS" | "MONTHS" | "NONE";
  maxClaims: number;
  bulkDiscounts: { minQty: number; pricePerUnit: number }[];
} | null {
  const parts = input.split("|").map((part) => part.trim());
  const price = Number(parts[0]);
  const name = parts[1] ?? "";
  const category = parts[2] || "Umum";
  const description = parts[3] ?? "";
  const rawType = (parts[4] || "STOCK").toUpperCase();
  const provider = parts[5] || "internal-stock";
  const deliveryType = (parts[6] || (rawType === "CUSTOM" ? "DYNAMIC_API" : "CREDENTIAL")).toUpperCase() as ProductDeliveryType;
  const deliveryMessage = parts[7] || "";
  const fileId = parts[8] || undefined;
  const fileUrl = parts[9] || undefined;
  const webhookUrl = parts[10] || undefined;
  let apiHeader: Record<string, string> | undefined;
  if (parts[11]) {
    try {
      const parsed = JSON.parse(parts[11]) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      apiHeader = Object.fromEntries(
        Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      );
    } catch {
      return null;
    }
  }
  const warrantyDuration = parts[12] ? Number(parts[12]) : 0;
  const warrantyUnit = (parts[13] || "NONE").toUpperCase() as "HOURS" | "DAYS" | "WEEKS" | "MONTHS" | "NONE";
  const maxClaims = parts[14] ? Number(parts[14]) : 1;
  const bulkDiscounts = parts[15] ? parts[15].split(";").map((tier) => {
    const [minQty, pricePerUnit] = tier.split(":").map(Number);
    return { minQty, pricePerUnit };
  }) : [];

  if (
    !Number.isSafeInteger(price) || price < 1 ||
    !name || name.length > 120 ||
    !category || category.length > 50 ||
    description.length > 1000 ||
    !["STOCK", "CUSTOM"].includes(rawType) ||
    !provider || provider.length > 100 ||
    !["CREDENTIAL", "FILE", "DYNAMIC_API", "MANUAL_PREORDER"].includes(deliveryType) ||
    deliveryMessage.length > 2000 ||
    (fileId && fileId.length > 300) ||
    (fileUrl && fileUrl.length > 2000) ||
    (webhookUrl && webhookUrl.length > 2000) ||
    warrantyDuration < 0 ||
    !["HOURS", "DAYS", "WEEKS", "MONTHS", "NONE"].includes(warrantyUnit) ||
    !Number.isSafeInteger(maxClaims) || maxClaims < 0 ||
    bulkDiscounts.some((tier) => !Number.isSafeInteger(tier.minQty) || tier.minQty < 2 || !Number.isSafeInteger(tier.pricePerUnit) || tier.pricePerUnit < 0)
  ) return null;

  return {
    price, name, category, description,
    fulfillmentType: rawType as "STOCK" | "CUSTOM",
    provider, deliveryType, deliveryMessage, fileId, fileUrl, webhookUrl,
    apiHeader, warrantyDuration, warrantyUnit, maxClaims, bulkDiscounts,
  };
}

export function parseStockInput(input: string): { productId: string; items: string[] } | null {
  const [rawProductId, ...rawItems] = input.split(/\r?\n/);
  const productId = rawProductId?.trim();
  const items = rawItems.map((item) => item.trim()).filter(Boolean);
  if (!productId || !/^[a-f\d]{24}$/i.test(productId) || items.length === 0 || items.length > 100 || items.some((item) => item.length > 1000)) return null;
  return { productId, items };
}
